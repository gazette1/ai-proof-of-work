// Step definitions, the linear runner, leases, retry and fallback, and resume.
// Each advance call acquires a lease, completes at most one workflow step or
// one provider attempt, and commits through a fenced checkpoint.

import { JsonContract, KernelError, canonicalJson, expectValid, hashJson } from "./contracts.ts";
import type { Contract, Json, Mode } from "./contracts.ts";
import { ApprovalQueue, ProposedActionContract, SimulationOutputContract, proposalHashOf } from "./approvals.ts";
import type { SimulationOutput } from "./approvals.ts";
import { StoreLimits, backoffDelay, utcDay } from "./limits.ts";
import { authorize, validateCaps } from "./policy.ts";
import type { Operation, PolicyConfig } from "./policy.ts";
import { maximumAttemptCost, estimateCost, resolvePrice } from "./pricing.ts";
import type { PricingTable } from "./pricing.ts";
import { ModelRequestContract, ProviderError } from "./provider.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "./provider.ts";
import type {
  Actor,
  AttemptSettlement,
  AttemptStatus,
  Clock,
  CreateRunResult,
  Fence,
  IdGenerator,
  ProviderAttemptRecord,
  RunRecord,
  StateStore,
  StepKind,
  StepRecord,
  TraceEvent,
  TraceFinish,
} from "./state.ts";
import { StaticToolRegistry } from "./tools.ts";
import type { ToolRegistry } from "./tools.ts";
import { makeTrace, redactAttributes } from "./tracing.ts";

export interface StepContext {
  runId: string;
  stepId: string;
  mode: Mode;
  input: Json;
  completed: Readonly<Record<string, Json>>;
  tools: ToolRegistry;
  now(): number;
  /** One provider attempt. Only model steps may call it, at most once per advance. */
  model(request: ModelRequest): Promise<ModelResponse>;
}

export interface StepSource {
  input: Json;
  completed: Readonly<Record<string, Json>>;
}

export interface StepDefinition<I, O> {
  id: string;
  kind: StepKind;
  input: Contract<I>;
  output: Contract<O>;
  /** Builds this step's input; defaults to the previous output or the run input. */
  select?(source: StepSource): unknown;
  execute(ctx: StepContext, input: I): Promise<O>;
  /** Allowlisted, non-sensitive attributes for the step trace. */
  traceAttributes?(output: O): Record<string, Json>;
}

export interface WorkflowDefinition {
  id: string;
  version: number;
  // `any` is permitted only at this heterogeneous registration boundary.
  steps: readonly StepDefinition<any, any>[];
  /** The step whose output becomes the run's safe output. */
  resultStepId?: string;
}

export interface AdvanceResult {
  run: RunRecord;
  nextEligibleAt: number | null;
  retryAfterMs: number | null;
}

export interface CreateRunRequest {
  mode: Mode;
  input: Json;
}

export interface Runner {
  create(actor: Actor, request: CreateRunRequest, idempotencyKey: string): Promise<CreateRunResult>;
  advance(actor: Actor, runId: string): Promise<AdvanceResult>;
  resume(actor: Actor, runId: string): Promise<AdvanceResult>;
}

export interface DemoRuntime {
  demoId: string;
  workflow: WorkflowDefinition;
  inputContract: Contract<Json>;
  /** Pinned workflow, contract, prompt, and fixture versions. */
  versions: Json;
}

export interface LiveProviders {
  primary: ModelProvider;
  fallback: ModelProvider | null;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RunnerDeps {
  store: StateStore;
  demo: DemoRuntime;
  clock: Clock;
  ids: IdGenerator;
  policy: PolicyConfig;
  replay: ModelProvider;
  live: LiveProviders | null;
  pricing: PricingTable | null;
  tools: StaticToolRegistry;
  /** LIVE requires this flag, providers, and a pricing table. */
  liveEnabled: boolean;
  timers?: Timers;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const RESUMABLE_CODES: readonly string[] = [
  "PROVIDER_EXHAUSTED",
  "PROVIDER_CONFIGURATION",
  "BUDGET_REQUEST_CAP",
  "BUDGET_DOLLAR_CAP",
  "PRICING_MISSING",
  "PRICING_EXPIRED",
  "PRICING_INVALID",
  "CAP_CONFIG_INVALID",
  "LIVE_INCIDENT",
  "STEP_FAILED",
];

const REASONS: Record<string, string> = {
  PROVIDER_EXHAUSTED:
    "The model providers did not return a usable response within the allowed attempts. Resume after provider status recovers.",
  PROVIDER_CONFIGURATION: "Provider credentials or model configuration were rejected. An operator must fix the configuration, then resume.",
  MODEL_OUTPUT_INVALID:
    "The model output failed the output contract on every allowed provider. Create a new run after the prompt or fixture is corrected.",
  MODEL_REQUEST_INVALID: "The model request failed its contract and no provider was called. Create a new run with valid input.",
  MODEL_REQUEST_REJECTED: "The provider rejected the request as invalid. Create a new run with valid input.",
  REPLAY_FIXTURE_MISSING:
    "No recorded fixture matches this request. REPLAY never calls a live model. Choose a supported example or add a reviewed fixture.",
  BUDGET_REQUEST_CAP: "The daily LIVE request cap is reached. Resume after the UTC day ends.",
  BUDGET_DOLLAR_CAP: "The daily LIVE spending cap is reached. Resume after the UTC day ends.",
  PRICING_MISSING: "Model pricing is missing. An operator must add verified prices and redeploy, then resume.",
  PRICING_EXPIRED: "Model pricing has expired. An operator must verify prices and redeploy, then resume.",
  PRICING_INVALID: "The pricing table is invalid. An operator must correct it and redeploy, then resume.",
  BILLING_MODE_UNSUPPORTED: "The selected model or request uses billing the kernel does not support. Create a new run.",
  CAP_CONFIG_INVALID: "Spending caps are not configured correctly. An operator must fix them, then resume.",
  LIVE_INCIDENT: "LIVE is disabled after usage exceeded a configured bound. An operator must review the incident.",
  RUN_VERSION_UNAVAILABLE: "This run was created with versions that are no longer deployed. Create a new run.",
  STEP_INPUT_INVALID: "A step input failed its contract. Create a new run.",
  STEP_OUTPUT_INVALID: "A step output failed its contract. Create a new run.",
  STEP_FAILED: "A step failed after the allowed attempts. Resume after the cause is fixed.",
  PERSISTED_STATE_INVALID: "Stored run state failed validation on read. Create a new run.",
  PROPOSAL_INVALID: "The proposed action failed validation. Create a new run.",
  SIMULATION_NOT_APPROVED: "The simulated write was attempted without an approved proposal.",
  PROPOSAL_TAMPERED: "The stored proposal no longer matches its approved hash. Nothing was written. Create a new run.",
};

function reasonFor(code: string): string {
  return REASONS[code] ?? "The run stopped. Create a new run.";
}

export function validateWorkflow(wf: WorkflowDefinition): void {
  const ids = new Set<string>();
  let proposalIndex = -1;
  let simulationIndex = -1;
  wf.steps.forEach((step, index) => {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(step.id)) throw new KernelError("WORKFLOW_INVALID", `Invalid step id ${step.id}.`, 500);
    if (ids.has(step.id)) throw new KernelError("WORKFLOW_INVALID", `Duplicate step id ${step.id}.`, 500);
    ids.add(step.id);
    if (step.kind === "proposal") {
      if (proposalIndex !== -1) throw new KernelError("WORKFLOW_INVALID", "At most one proposal step is allowed.", 500);
      proposalIndex = index;
    }
    if (step.kind === "simulation") {
      if (simulationIndex !== -1) throw new KernelError("WORKFLOW_INVALID", "At most one simulation step is allowed.", 500);
      simulationIndex = index;
    }
  });
  if (wf.steps.length === 0) throw new KernelError("WORKFLOW_INVALID", "A workflow needs at least one step.", 500);
  if (simulationIndex !== -1 && (proposalIndex === -1 || simulationIndex !== wf.steps.length - 1 || proposalIndex !== simulationIndex - 1)) {
    throw new KernelError("WORKFLOW_INVALID", "The simulation step must be last and directly follow the proposal step.", 500);
  }
  if (proposalIndex !== -1 && simulationIndex === -1) {
    throw new KernelError("WORKFLOW_INVALID", "A proposal step requires a simulation step.", 500);
  }
  if (wf.resultStepId !== undefined && !ids.has(wf.resultStepId)) {
    throw new KernelError("WORKFLOW_INVALID", "resultStepId does not name a step.", 500);
  }
}

interface AttemptPlanNext {
  kind: "next";
  provider: ModelProvider;
  role: "primary" | "fallback";
  priorAttempts: number;
}
interface AttemptPlanExhausted {
  kind: "exhausted";
  code: string;
}
type AttemptPlan = AttemptPlanNext | AttemptPlanExhausted;

interface AttemptInFlight {
  attemptId: string;
  traceId: string;
  attemptNo: number;
  startedAt: number;
  reserved: number;
  provider: ModelProvider;
  role: "primary" | "fallback";
  charge: boolean;
  response: ModelResponse | null;
}

const PRE_DISPATCH_CODES: readonly string[] = [
  "MODEL_REQUEST_INVALID",
  "PRICING_MISSING",
  "PRICING_EXPIRED",
  "PRICING_INVALID",
  "BILLING_MODE_UNSUPPORTED",
  "CAP_CONFIG_INVALID",
  "BUDGET_REQUEST_CAP",
  "BUDGET_DOLLAR_CAP",
  "LIVE_INCIDENT",
];

export class KernelRunner implements Runner {
  readonly deps: RunnerDeps;
  readonly queue: ApprovalQueue;
  private readonly limits: StoreLimits;
  private readonly timers: Timers;

  constructor(deps: RunnerDeps) {
    validateWorkflow(deps.demo.workflow);
    this.deps = deps;
    this.queue = new ApprovalQueue(deps.store, deps.clock, deps.ids);
    this.limits = new StoreLimits(deps.store, deps.pricing, () => deps.clock.now());
    this.timers = deps.timers ?? defaultTimers;
  }

  liveAvailable(): boolean {
    return this.deps.liveEnabled && this.deps.live !== null && this.deps.pricing !== null;
  }

  async create(actor: Actor, request: CreateRunRequest, idempotencyKey: string): Promise<CreateRunResult> {
    const { store, demo, clock, ids, policy } = this.deps;
    const now = clock.now();
    authorize(actor, request.mode === "LIVE" ? "run:create:live" : "run:create:replay", undefined, now);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) {
      throw new KernelError("IDEMPOTENCY_KEY_INVALID", "Idempotency-Key must be 8 to 128 letters, digits, underscores, or hyphens.", 400);
    }
    if (request.mode !== "REPLAY" && request.mode !== "LIVE") throw new KernelError("MODE_INVALID", "Mode must be REPLAY or LIVE.", 422);
    if (request.mode === "LIVE" && !this.liveAvailable()) {
      throw new KernelError("LIVE_DISABLED", "LIVE mode is not available on this deployment.", 403);
    }
    const input = expectValid(demo.inputContract, request.input, "INPUT_INVALID");
    const requestHash = await hashJson({ mode: request.mode, input });
    const result = await store.createRun(
      {
        id: ids.next("run"),
        demoId: demo.demoId,
        ownerSessionId: actor.sessionId,
        requestHash,
        mode: request.mode,
        workflowVersion: demo.workflow.version,
        versions: demo.versions,
        input,
        createdAt: now,
        expiresAt: now + policy.runTtlMs,
        maxActiveRuns: policy.maxActiveRuns,
      },
      idempotencyKey
    );
    if (!result.created && result.run.requestHash !== requestHash) {
      throw new KernelError("IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used with a different request.", 409);
    }
    return result;
  }

  /** Loads a run and authorizes access; inaccessible runs are reported as absent. */
  async getVisibleRun(actor: Actor, runId: string, operation: Operation): Promise<RunRecord> {
    const { store, clock } = this.deps;
    const run = await store.getRun(runId);
    if (!run) throw new KernelError("NOT_FOUND", "Run not found.", 404);
    let approvalRelated = false;
    if (actor.role === "approver" && run.ownerSessionId !== actor.sessionId) {
      approvalRelated = (await store.getApprovalForRun(runId)) !== null;
    }
    authorize(actor, operation, { ownerSessionId: run.ownerSessionId, approvalRelated }, clock.now());
    return run;
  }

  private sameVersions(run: RunRecord): boolean {
    const { demo } = this.deps;
    return (
      run.demoId === demo.demoId &&
      run.workflowVersion === demo.workflow.version &&
      canonicalJson(run.versions) === canonicalJson(demo.versions)
    );
  }

  private idle(run: RunRecord): AdvanceResult {
    if (run.state === "RUNNING" || run.state === "CREATED") {
      const now = this.deps.clock.now();
      const at = run.resumeAfter !== null && run.resumeAfter > now ? run.resumeAfter : now;
      return { run, nextEligibleAt: at, retryAfterMs: at - now };
    }
    return { run, nextEligibleAt: null, retryAfterMs: null };
  }

  async advance(actor: Actor, runId: string): Promise<AdvanceResult> {
    const run = await this.getVisibleRun(actor, runId, "run:advance");
    return this.advanceRun(run);
  }

  async advanceRun(run: RunRecord): Promise<AdvanceResult> {
    const { store, clock, ids, policy } = this.deps;
    if (run.state !== "CREATED" && run.state !== "RUNNING") return this.idle(run);
    const now = clock.now();
    if (run.resumeAfter !== null && run.resumeAfter > now) return this.idle(run);
    const token = ids.next("lease");
    const acquired = await store.acquireLease(run.id, run.version, token, now, now + policy.leaseMs);
    if (!acquired) throw new KernelError("RUN_BUSY", "Another request is advancing this run. Retry shortly.", 409, true);
    const fence: Fence = { runId: run.id, leaseToken: token, version: run.version + 1, now };
    try {
      await this.unit(run, fence);
    } catch (error) {
      try {
        await store.releaseLease(run.id, token);
      } catch {
        // Storage is unavailable; the lease expires on its own.
      }
      throw error;
    }
    const fresh = await store.getRun(run.id);
    if (!fresh) throw new KernelError("NOT_FOUND", "Run not found.", 404);
    return this.idle(fresh);
  }

  async resume(actor: Actor, runId: string): Promise<AdvanceResult> {
    const { store, clock, ids } = this.deps;
    const run = await this.getVisibleRun(actor, runId, "run:resume");
    if (run.state !== "DEAD_LETTER") throw new KernelError("RUN_NOT_DEAD_LETTER", "Only a dead-lettered run can be resumed.", 409);
    const code = run.deadLetterCode ?? "";
    if (!RESUMABLE_CODES.includes(code)) {
      throw new KernelError("RESUME_NOT_ELIGIBLE", `This run cannot be resumed (${code}). ${reasonFor(code)}`, 409);
    }
    if (!this.sameVersions(run)) throw new KernelError("RUN_VERSION_UNAVAILABLE", reasonFor("RUN_VERSION_UNAVAILABLE"), 409);
    const now = clock.now();
    const stepId = this.deps.demo.workflow.steps[run.nextStepIndex]?.id ?? "run";
    const ok = await store.reopenDeadLetter(
      run.id,
      run.version,
      actor,
      now,
      makeTrace({
        id: ids.next("trc"),
        runId: run.id,
        stepId,
        attempt: 0,
        kind: "recovery",
        startedAt: now,
        endedAt: now,
        attributes: { status: "RESUMED", errorCode: code, role: actor.role, usage: "NOT_APPLICABLE" },
      })
    );
    if (!ok) throw new KernelError("RUN_CONFLICT", "The run changed. Reload and try again.", 409, true);
    const fresh = await store.getRun(run.id);
    if (!fresh) throw new KernelError("NOT_FOUND", "Run not found.", 404);
    return this.idle(fresh);
  }

  // -------------------------------------------------------------------------
  // One bounded unit of work under a lease
  // -------------------------------------------------------------------------

  private at(fence: Fence): Fence {
    return { ...fence, now: this.deps.clock.now() };
  }

  private async deadLetter(
    fence: Fence,
    stepId: string,
    code: string,
    extra: { traceFinish?: TraceFinish[]; traceInsert?: TraceEvent[]; settlement?: AttemptSettlement | null } = {}
  ): Promise<void> {
    const ok = await this.deps.store.markDeadLetter({
      fence: this.at(fence),
      stepId,
      code,
      reason: reasonFor(code),
      traceFinish: extra.traceFinish ?? [],
      traceInsert: extra.traceInsert ?? [],
      settlement: extra.settlement ?? null,
    });
    if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
  }

  private stepTrace(runId: string, stepId: string, attempt: number, startedAt: number, validation: TraceEvent["validation"], attributes: Record<string, Json>): TraceEvent {
    return makeTrace({
      id: this.deps.ids.next("trc"),
      runId,
      stepId,
      attempt,
      kind: "step",
      startedAt,
      endedAt: this.deps.clock.now(),
      validation,
      attributes: { usage: "NOT_APPLICABLE", ...attributes },
    });
  }

  private async unit(run: RunRecord, fence: Fence): Promise<void> {
    const { store, demo, clock, ids } = this.deps;
    const wf = demo.workflow;
    const index = run.nextStepIndex;
    const def = wf.steps[index];
    const traceStepId = def?.id ?? "run";

    await store.recoverInterrupted(
      this.at(fence),
      makeTrace({
        id: ids.next("trc"),
        runId: run.id,
        stepId: traceStepId,
        attempt: 0,
        kind: "recovery",
        startedAt: fence.now,
        endedAt: fence.now,
        attributes: { status: "RECOVERED", recovered: true, usage: "NOT_APPLICABLE" },
      })
    );

    if (!this.sameVersions(run)) return this.deadLetter(fence, traceStepId, "RUN_VERSION_UNAVAILABLE");
    if (!def) return this.deadLetter(fence, traceStepId, "PERSISTED_STATE_INVALID");

    const rows = await store.getSteps(run.id);
    const completed: Record<string, Json> = {};
    for (const prior of wf.steps.slice(0, index)) {
      const row = rows.find((r) => r.stepId === prior.id);
      if (!row || row.state !== "COMPLETED" || !prior.output.validate(row.output).ok) {
        return this.deadLetter(fence, def.id, "PERSISTED_STATE_INVALID");
      }
      completed[prior.id] = row.output as Json;
    }
    if (!demo.inputContract.validate(run.input).ok) return this.deadLetter(fence, def.id, "PERSISTED_STATE_INVALID");
    Object.freeze(completed);

    const previous = index === 0 ? null : wf.steps[index - 1];
    const raw = def.select
      ? def.select({ input: run.input, completed })
      : previous
        ? completed[previous.id]
        : run.input;
    const inCheck = def.input.validate(raw);
    if (!inCheck.ok) return this.deadLetter(fence, def.id, "STEP_INPUT_INVALID");
    const inputHash = await hashJson(raw as Json);
    const row = rows.find((r) => r.stepId === def.id) ?? null;
    const beginFence = this.at(fence);
    const begun = await store.beginStep(beginFence, { stepId: def.id, ordinal: index, kind: def.kind, inputHash });
    if (!begun) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
    const attemptNo = (row?.attemptCount ?? 0) + 1;
    const stepStartedAt = row?.startedAt ?? beginFence.now;

    if (def.kind === "simulation") {
      try {
        await this.queue.applyToSimulation(run.id, fence, def.id, stepStartedAt);
      } catch (error) {
        if (error instanceof KernelError && ["SIMULATION_NOT_APPROVED", "PROPOSAL_TAMPERED", "PROPOSAL_INVALID"].includes(error.code)) {
          return this.deadLetter(fence, def.id, error.code);
        }
        throw error;
      }
      return;
    }
    if (def.kind === "model") return this.modelUnit(run, fence, def, inCheck.value, completed, row, attemptNo, stepStartedAt);
    return this.plainUnit(run, fence, def, inCheck.value, completed, attemptNo, stepStartedAt);
  }

  private context(
    run: RunRecord,
    def: StepDefinition<unknown, unknown>,
    completed: Readonly<Record<string, Json>>,
    tools: ToolRegistry,
    model: (request: ModelRequest) => Promise<ModelResponse>
  ): StepContext {
    const clock = this.deps.clock;
    return {
      runId: run.id,
      stepId: def.id,
      mode: run.mode,
      input: run.input,
      completed,
      tools,
      now: () => clock.now(),
      model,
    };
  }

  private nextState(def: StepDefinition<unknown, unknown>): "RUNNING" | "SUCCEEDED" {
    const steps = this.deps.demo.workflow.steps;
    return steps[steps.length - 1]?.id === def.id ? "SUCCEEDED" : "RUNNING";
  }

  private runOutput(def: StepDefinition<unknown, unknown>, output: Json): Json | null {
    const resultStepId = this.deps.demo.workflow.resultStepId;
    return resultStepId === def.id ? output : null;
  }

  private async plainUnit(
    run: RunRecord,
    fence: Fence,
    def: StepDefinition<unknown, unknown>,
    input: unknown,
    completed: Readonly<Record<string, Json>>,
    attemptNo: number,
    stepStartedAt: number
  ): Promise<void> {
    const { store, ids, policy, clock } = this.deps;
    const toolTraces: TraceEvent[] = [];
    const tools = this.deps.tools.withSink({ record: (e) => toolTraces.push(e), nextId: () => ids.next("trc"), attempt: attemptNo });
    const ctx = this.context(run, def, completed, tools, async () => {
      throw new KernelError("MODEL_NOT_ALLOWED", "Only model steps may call a model.", 500);
    });
    let output: unknown;
    try {
      output = await def.execute(ctx, input);
    } catch (error) {
      if (error instanceof KernelError && (error.code === "STORAGE_UNAVAILABLE" || error.code === "LEASE_LOST")) throw error;
      const code = error instanceof KernelError ? error.code : "STEP_FAILED";
      const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "FAILED", errorCode: code });
      if (error instanceof KernelError && error.retryable && attemptNo < policy.retry.stepMaxAttempts) {
        const delay = backoffDelay(policy, attemptNo, null);
        const ok = await store.checkpoint({
          fence: this.at(fence),
          stepId: def.id,
          stepState: "RETRY_WAIT",
          output: null,
          outputHash: null,
          nextAttemptAt: clock.now() + delay,
          lastErrorCode: code,
          traceFinish: [],
          traceInsert: [...toolTraces, failTrace],
          settlement: null,
          nextState: "RUNNING",
          runOutput: null,
          proposal: null,
        });
        if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
        return;
      }
      return this.deadLetter(fence, def.id, "STEP_FAILED", { traceInsert: [...toolTraces, failTrace] });
    }

    const outCheck = def.output.validate(output);
    if (!outCheck.ok) {
      const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "OUTPUT_INVALID" });
      return this.deadLetter(fence, def.id, "STEP_OUTPUT_INVALID", { traceInsert: [...toolTraces, failTrace] });
    }
    const value = outCheck.value as Json;
    const attrs = def.traceAttributes ? def.traceAttributes(outCheck.value) : {};

    if (def.kind === "proposal") {
      if (value === null) {
        const trace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "PASS", { ...attrs, status: "NO_ACTION" });
        const ok = await store.checkpoint({
          fence: this.at(fence),
          stepId: def.id,
          stepState: "COMPLETED",
          output: null,
          outputHash: await hashJson(null),
          nextAttemptAt: null,
          lastErrorCode: null,
          traceFinish: [],
          traceInsert: [...toolTraces, trace],
          settlement: null,
          nextState: "SUCCEEDED",
          runOutput: null,
          proposal: null,
        });
        if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
        return;
      }
      const proposalCheck = ProposedActionContract.validate(value);
      if (!proposalCheck.ok || (await proposalHashOf(proposalCheck.value)) !== proposalCheck.value.proposalHash) {
        const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "PROPOSAL_INVALID" });
        return this.deadLetter(fence, def.id, "PROPOSAL_INVALID", { traceInsert: [...toolTraces, failTrace] });
      }
      const approvalId = ids.next("apr");
      const proposalHash = proposalCheck.value.proposalHash;
      const trace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "PASS", { ...attrs, status: "PROPOSED", approvalId, proposalHash });
      const approvalTrace = makeTrace({
        id: ids.next("trc"),
        runId: run.id,
        stepId: def.id,
        attempt: attemptNo,
        kind: "approval",
        startedAt: clock.now(),
        endedAt: clock.now(),
        validation: "PASS",
        attributes: { status: "PENDING", approvalId, proposalHash, usage: "NOT_APPLICABLE" },
      });
      const ok = await store.checkpoint({
        fence: this.at(fence),
        stepId: def.id,
        stepState: "COMPLETED",
        output: value,
        outputHash: await hashJson(value),
        nextAttemptAt: null,
        lastErrorCode: null,
        traceFinish: [],
        traceInsert: [...toolTraces, trace, approvalTrace],
        settlement: null,
        nextState: "WAITING_APPROVAL",
        runOutput: null,
        proposal: { approvalId, proposal: value, proposalHash },
      });
      if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
      return;
    }

    const trace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "PASS", { ...attrs, status: "COMPLETED" });
    const ok = await store.checkpoint({
      fence: this.at(fence),
      stepId: def.id,
      stepState: "COMPLETED",
      output: value,
      outputHash: await hashJson(value),
      nextAttemptAt: null,
      lastErrorCode: null,
      traceFinish: [],
      traceInsert: [...toolTraces, trace],
      settlement: null,
      nextState: this.nextState(def),
      runOutput: this.runOutput(def, value),
      proposal: null,
    });
    if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
  }

  // -------------------------------------------------------------------------
  // Model steps: one provider attempt per advance
  // -------------------------------------------------------------------------

  private providersFor(mode: Mode): LiveProviders {
    if (mode === "REPLAY") return { primary: this.deps.replay, fallback: null };
    if (!this.deps.live) throw new KernelError("LIVE_DISABLED", "LIVE mode is not available on this deployment.", 403);
    return this.deps.live;
  }

  plan(mode: Mode, history: readonly Pick<ProviderAttemptRecord, "provider" | "model" | "status">[]): AttemptPlan {
    const { policy } = this.deps;
    const { primary, fallback } = this.providersFor(mode);
    const closing: readonly AttemptStatus[] = ["INVALID_OUTPUT", "FAILED_CONFIG", "FAILED_REQUEST"];
    const of = (p: ModelProvider) => history.filter((a) => a.provider === p.name && a.model === p.model);
    const primaryAttempts = of(primary);
    const primaryClosed =
      primaryAttempts.length >= policy.retry.primaryMaxAttempts || primaryAttempts.some((a) => closing.includes(a.status));
    if (!primaryClosed) return { kind: "next", provider: primary, role: "primary", priorAttempts: primaryAttempts.length };
    if (fallback && !history.some((a) => a.status === "FAILED_REQUEST")) {
      const fallbackAttempts = of(fallback);
      const fallbackClosed =
        fallbackAttempts.length >= policy.retry.fallbackMaxAttempts || fallbackAttempts.some((a) => closing.includes(a.status));
      if (!fallbackClosed) return { kind: "next", provider: fallback, role: "fallback", priorAttempts: fallbackAttempts.length };
    }
    const last = history[history.length - 1];
    const code =
      last?.status === "INVALID_OUTPUT"
        ? "MODEL_OUTPUT_INVALID"
        : last?.status === "FAILED_CONFIG"
          ? "PROVIDER_CONFIGURATION"
          : last?.status === "FAILED_REQUEST"
            ? "MODEL_REQUEST_REJECTED"
            : "PROVIDER_EXHAUSTED";
    return { kind: "exhausted", code };
  }

  private async modelUnit(
    run: RunRecord,
    fence: Fence,
    def: StepDefinition<unknown, unknown>,
    input: unknown,
    completed: Readonly<Record<string, Json>>,
    row: StepRecord | null,
    attemptNo: number,
    stepStartedAt: number
  ): Promise<void> {
    const { store, ids, policy, clock, pricing } = this.deps;
    const windowStart = row?.startedAt ?? 0;
    const allAttempts = await store.getAttempts(run.id, def.id);
    const history = allAttempts.filter((a) => a.createdAt >= windowStart);
    const plan = this.plan(run.mode, history);
    if (plan.kind === "exhausted") return this.deadLetter(fence, def.id, plan.code);

    const charge = run.mode === "LIVE";
    let used = false;
    let inFlight: AttemptInFlight | null = null;
    const nextAttemptNumber = allAttempts.reduce((m, a) => Math.max(m, a.attempt), 0) + 1;

    const gateway = async (request: ModelRequest): Promise<ModelResponse> => {
      if (used) throw new KernelError("ONE_ATTEMPT_PER_ADVANCE", "A step may make one provider attempt per advance.", 500);
      used = true;
      if (!ModelRequestContract.validate(request).ok) {
        throw new KernelError("MODEL_REQUEST_INVALID", reasonFor("MODEL_REQUEST_INVALID"), 422);
      }
      if (request.maxOutputTokens > policy.maxOutputTokens) {
        throw new KernelError("MODEL_REQUEST_INVALID", reasonFor("MODEL_REQUEST_INVALID"), 422);
      }
      const provider = plan.provider;
      const now = clock.now();
      let reserved = 0;
      let pricingVersion = "replay";
      let caps = { requestLimit: 0, dollarLimitMicros: 0 };
      if (charge) {
        resolvePrice(pricing, provider.model, now);
        reserved = maximumAttemptCost(pricing as PricingTable, provider.model, request.maxOutputTokens);
        pricingVersion = (pricing as PricingTable).version;
        caps = validateCaps(policy.live.requestLimitPerDay, policy.live.dollarLimitMicrosPerDay);
      }
      const attemptId = ids.next("att");
      const traceId = ids.next("trc");
      await this.limits.reserveAttempt({
        attemptId,
        runId: run.id,
        stepId: def.id,
        attempt: nextAttemptNumber,
        scope: charge ? policy.live.scope : "replay",
        utcDay: utcDay(now),
        provider: provider.name,
        model: provider.model,
        reservedMicros: reserved,
        pricingVersion,
        requestLimit: caps.requestLimit,
        dollarLimitMicros: caps.dollarLimitMicros,
        now,
        charge,
        fence: this.at(fence),
        openTrace: makeTrace({
          id: traceId,
          runId: run.id,
          stepId: def.id,
          attempt: nextAttemptNumber,
          kind: "provider",
          startedAt: now,
          provider: provider.name,
          model: provider.model,
          reservedCostMicros: reserved,
          pricingVersion: charge ? pricingVersion : null,
          attributes: { status: "DISPATCHED", role: plan.role, measurement: run.mode, usage: "PENDING" },
        }),
      });
      inFlight = {
        attemptId,
        traceId,
        attemptNo: nextAttemptNumber,
        startedAt: now,
        reserved,
        provider,
        role: plan.role,
        charge,
        response: null,
      };
      const flight: AttemptInFlight = inFlight;
      const controller = new AbortController();
      const handle = this.timers.setTimeout(
        () => controller.abort(new DOMException("Provider request timed out.", "TimeoutError")),
        policy.providerTimeoutMs
      );
      try {
        const response = await provider.generate(request, controller.signal);
        flight.response = response;
        return response;
      } finally {
        this.timers.clearTimeout(handle);
      }
    };

    const toolTraces: TraceEvent[] = [];
    const tools = this.deps.tools.withSink({ record: (e) => toolTraces.push(e), nextId: () => ids.next("trc"), attempt: attemptNo });
    const ctx = this.context(run, def, completed, tools, gateway);

    let output: unknown;
    let failure: unknown = null;
    try {
      output = await def.execute(ctx, input);
    } catch (error) {
      failure = error;
    }
    const attempt = inFlight as AttemptInFlight | null;

    if (failure !== null) {
      if (failure instanceof KernelError && (failure.code === "STORAGE_UNAVAILABLE" || failure.code === "LEASE_LOST")) throw failure;
      if (!attempt) {
        // Failed before any dispatch: zero provider calls.
        const code = failure instanceof KernelError && PRE_DISPATCH_CODES.includes(failure.code) ? failure.code : "STEP_FAILED";
        const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "NOT_DISPATCHED", errorCode: code });
        return this.deadLetter(fence, def.id, code, { traceInsert: [...toolTraces, failTrace] });
      }
      return this.attemptFailed(run, fence, def, history, attempt, failure, toolTraces, attemptNo, stepStartedAt);
    }

    if (!attempt) {
      // A model step that made no attempt is a step definition error.
      const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "NO_MODEL_CALL" });
      return this.deadLetter(fence, def.id, "STEP_FAILED", { traceInsert: [...toolTraces, failTrace] });
    }
    const response = attempt.response as ModelResponse;
    const outCheck = def.output.validate(output);
    const now = clock.now();
    const cost = attempt.charge ? estimateCost(pricing as PricingTable, attempt.provider.model, response.inputTokens, response.outputTokens) : 0;
    const overBound = attempt.charge && cost > attempt.reserved;
    const status: AttemptStatus = overBound ? "OVER_BOUND" : outCheck.ok ? "SUCCEEDED" : "INVALID_OUTPUT";
    const providerAttrs: Record<string, Json> = {
      status,
      role: attempt.role,
      measurement: run.mode,
      usage: "MEASURED",
      stopReason: response.stopReason,
    };
    if (overBound) providerAttrs.alert = "USAGE_EXCEEDED_BOUND";
    if (response.replay) {
      providerAttrs.fixtureOrigin = response.replay.origin;
      providerAttrs.fixtureKey = response.replay.fixtureKey;
      providerAttrs.recordedInputTokens = response.replay.recordedInputTokens;
      providerAttrs.recordedOutputTokens = response.replay.recordedOutputTokens;
    }
    const finish: TraceFinish = {
      id: attempt.traceId,
      endedAt: now,
      latencyMs: now - attempt.startedAt,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      estimatedCostMicros: cost,
      validation: outCheck.ok ? "PASS" : "FAIL",
      attributes: redactAttributes(providerAttrs),
    };
    const settlement: AttemptSettlement = {
      attemptId: attempt.attemptId,
      status,
      settledMicros: cost,
      providerRequestId: response.providerRequestId,
    };

    if (!outCheck.ok) {
      return this.retryOrDeadLetter(run, fence, def, [...history, { provider: attempt.provider.name, model: attempt.provider.model, status }], attempt, null, "MODEL_OUTPUT_INVALID", finish, settlement, toolTraces, attemptNo, stepStartedAt);
    }
    const value = outCheck.value as Json;
    const attrs = def.traceAttributes ? def.traceAttributes(outCheck.value) : {};
    const stepTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "PASS", { ...attrs, status: "COMPLETED" });
    const ok = await store.checkpoint({
      fence: this.at(fence),
      stepId: def.id,
      stepState: "COMPLETED",
      output: value,
      outputHash: await hashJson(value),
      nextAttemptAt: null,
      lastErrorCode: null,
      traceFinish: [finish],
      traceInsert: [...toolTraces, stepTrace],
      settlement,
      nextState: this.nextState(def),
      runOutput: this.runOutput(def, value),
      proposal: null,
    });
    if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
  }

  private async attemptFailed(
    run: RunRecord,
    fence: Fence,
    def: StepDefinition<unknown, unknown>,
    history: readonly Pick<ProviderAttemptRecord, "provider" | "model" | "status">[],
    attempt: AttemptInFlight,
    failure: unknown,
    toolTraces: TraceEvent[],
    attemptNo: number,
    stepStartedAt: number
  ): Promise<void> {
    const { clock, pricing } = this.deps;
    const now = clock.now();
    let status: AttemptStatus;
    let settledMicros: number | null = null;
    let errorClass = "unknown";
    let httpStatus: number | null = null;
    let retryAfterMs: number | null = null;
    let usage: { inputTokens: number; outputTokens: number } | null = null;
    let deadCode: string;
    if (failure instanceof ProviderError) {
      errorClass = failure.errorClass;
      httpStatus = failure.httpStatus;
      retryAfterMs = failure.retryAfterMs;
      if (failure.transient) {
        status = "FAILED_TRANSIENT";
        deadCode = "PROVIDER_EXHAUSTED";
      } else if (failure.errorClass === "auth" || failure.errorClass === "config") {
        status = "FAILED_CONFIG";
        deadCode = "PROVIDER_CONFIGURATION";
      } else if (failure.errorClass === "invalid_output") {
        status = "INVALID_OUTPUT";
        deadCode = "MODEL_OUTPUT_INVALID";
        usage = failure.usage;
      } else if (failure.errorClass === "replay_missing") {
        status = "FAILED_REQUEST";
        deadCode = "REPLAY_FIXTURE_MISSING";
        settledMicros = 0;
      } else {
        status = "FAILED_REQUEST";
        deadCode = "MODEL_REQUEST_REJECTED";
      }
    } else {
      // The response arrived but the step failed afterward; usage is not trusted.
      status = "UNKNOWN";
      deadCode = "STEP_FAILED";
    }
    if (usage && attempt.charge) {
      settledMicros = estimateCost(pricing as PricingTable, attempt.provider.model, usage.inputTokens, usage.outputTokens);
    } else if (usage && !attempt.charge) {
      settledMicros = 0;
    }
    if (!attempt.charge && settledMicros === null) settledMicros = 0;
    const attrs: Record<string, Json> = {
      status,
      role: attempt.role,
      measurement: run.mode,
      errorClass,
      usage: usage ? "MEASURED" : "UNKNOWN",
    };
    if (httpStatus !== null) attrs.httpStatus = httpStatus;
    if (retryAfterMs !== null) attrs.retryAfterMs = retryAfterMs;
    if (status === "FAILED_CONFIG") attrs.alert = "PROVIDER_CONFIGURATION";
    const finish: TraceFinish = {
      id: attempt.traceId,
      endedAt: now,
      latencyMs: now - attempt.startedAt,
      inputTokens: usage ? usage.inputTokens : null,
      outputTokens: usage ? usage.outputTokens : null,
      estimatedCostMicros: usage ? settledMicros : attempt.charge ? null : 0,
      validation: status === "INVALID_OUTPUT" ? "FAIL" : "NOT_APPLICABLE",
      attributes: redactAttributes(attrs),
    };
    const settlement: AttemptSettlement = {
      attemptId: attempt.attemptId,
      status: status as Exclude<AttemptStatus, "RESERVED">,
      settledMicros,
      providerRequestId: failure instanceof ProviderError ? failure.providerRequestId : null,
    };
    if (deadCode === "REPLAY_FIXTURE_MISSING" || deadCode === "MODEL_REQUEST_REJECTED" || deadCode === "STEP_FAILED") {
      const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "FAILED", errorCode: deadCode });
      return this.deadLetter(fence, def.id, deadCode, { traceFinish: [finish], traceInsert: [...toolTraces, failTrace], settlement });
    }
    const nextHistory = [...history, { provider: attempt.provider.name, model: attempt.provider.model, status }];
    return this.retryOrDeadLetter(run, fence, def, nextHistory, attempt, retryAfterMs, deadCode, finish, settlement, toolTraces, attemptNo, stepStartedAt);
  }

  private async retryOrDeadLetter(
    run: RunRecord,
    fence: Fence,
    def: StepDefinition<unknown, unknown>,
    nextHistory: readonly Pick<ProviderAttemptRecord, "provider" | "model" | "status">[],
    attempt: AttemptInFlight,
    retryAfterMs: number | null,
    deadCode: string,
    finish: TraceFinish,
    settlement: AttemptSettlement,
    toolTraces: TraceEvent[],
    attemptNo: number,
    stepStartedAt: number
  ): Promise<void> {
    const { store, clock, policy } = this.deps;
    const next = this.plan(run.mode, nextHistory);
    if (next.kind === "exhausted") {
      const failTrace = this.stepTrace(run.id, def.id, attemptNo, stepStartedAt, "FAIL", { status: "FAILED", errorCode: next.code });
      return this.deadLetter(fence, def.id, next.code, { traceFinish: [finish], traceInsert: [...toolTraces, failTrace], settlement });
    }
    const sameProvider = next.provider === attempt.provider;
    const delay = sameProvider ? backoffDelay(policy, next.priorAttempts, retryAfterMs) : 0;
    const finishAttrs = { ...(finish.attributes as Record<string, Json>), delayMs: delay, nextProvider: next.role };
    const ok = await store.checkpoint({
      fence: this.at(fence),
      stepId: def.id,
      stepState: "RETRY_WAIT",
      output: null,
      outputHash: null,
      nextAttemptAt: clock.now() + delay,
      lastErrorCode: deadCode === "PROVIDER_EXHAUSTED" ? "PROVIDER_TRANSIENT" : deadCode,
      traceFinish: [{ ...finish, attributes: redactAttributes(finishAttrs) }],
      traceInsert: toolTraces,
      settlement,
      nextState: "RUNNING",
      runOutput: null,
      proposal: null,
    });
    if (!ok) throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
  }
}

/**
 * The kernel-owned simulation step. The runner never calls execute for it; the
 * write happens only through ApprovalQueue.applyToSimulation.
 */
export function simulationStep(id: string): StepDefinition<Json, SimulationOutput> {
  return {
    id,
    kind: "simulation",
    input: JsonContract,
    output: SimulationOutputContract,
    select: () => null,
    execute: async () => {
      throw new KernelError("SIMULATION_DIRECT_CALL", "The simulation step cannot be executed directly.", 500);
    },
  };
}

// ---------------------------------------------------------------------------
// Demo registration
// ---------------------------------------------------------------------------

export interface ExampleSummary {
  id: string;
  label: string;
  tags: string[];
}

/** How the generic evaluation harness reads a demo's step outputs. */
export interface EvaluationAdapter {
  modelStepId: string;
  decisionStepId: string;
  fieldsOf(extraction: Json): Record<string, Json>;
  evidenceValid(input: Json, extraction: Json): boolean;
  dispositionOf(decision: Json): string;
  reasonCodesOf(decision: Json): string[];
}

export interface DemoDefinition {
  id: string;
  title: string;
  disclaimer: string;
  runtime: DemoRuntime;
  fixtures: import("./provider-replay.ts").ReplayFixture[];
  fixtureContext: import("./provider-replay.ts").FixtureKeyContext;
  examples: ReadonlyMap<string, Json>;
  featured: ExampleSummary[];
  registerTools(registry: StaticToolRegistry): void;
  evaluation: EvaluationAdapter;
}
