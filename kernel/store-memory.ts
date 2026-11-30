// In-memory StateStore with the same atomic semantics as the D1 store.
// Every method performs its checks and writes synchronously after a single
// scheduling yield, so no other operation can interleave inside a method.
// Foreign-key and uniqueness rules mirror migrations/0001_initial.sql.

import { KernelError } from "./contracts.ts";
import type { Json } from "./contracts.ts";
import type {
  Actor,
  ApprovalRecord,
  AttemptSettlement,
  CapRecord,
  CheckpointCommit,
  CleanupResult,
  Clock,
  CreateRunResult,
  DeadLetterCommit,
  DecisionCommit,
  Fence,
  NewRun,
  ProviderAttemptRecord,
  RateResult,
  RecoveryResult,
  ReservationOutcome,
  ReservationRow,
  RunRecord,
  SessionRecord,
  SimulatedRecord,
  SimulationCommit,
  StateStore,
  StepBegin,
  StepRecord,
  TraceEvent,
  TraceFinish,
} from "./state.ts";

const ACTIVE: readonly string[] = ["CREATED", "RUNNING", "WAITING_APPROVAL"];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

export class MemoryStateStore implements StateStore {
  readonly clock: Clock;
  private readonly runs = new Map<string, RunRecord>();
  private readonly steps = new Map<string, StepRecord>();
  private readonly traces: TraceEvent[] = [];
  private readonly approvals = new Map<string, ApprovalRecord>();
  private readonly simulated = new Map<string, SimulatedRecord>();
  private readonly attempts = new Map<string, ProviderAttemptRecord>();
  private readonly caps = new Map<string, CapRecord>();
  private readonly rate = new Map<string, { count: number; expiresAt: number }>();
  private readonly sessions = new Map<string, SessionRecord>();
  /** When set, every call fails as if storage were unavailable. */
  failing = false;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private async enter(): Promise<void> {
    await yieldTurn();
    if (this.failing) throw new KernelError("STORAGE_UNAVAILABLE", "State storage is unavailable.", 503, true);
  }

  private fenced(f: Fence): RunRecord | null {
    const run = this.runs.get(f.runId);
    if (!run) return null;
    if (run.leaseToken !== f.leaseToken || run.version !== f.version) return null;
    if (run.leaseExpiresAt === null || run.leaseExpiresAt <= f.now) return null;
    return run;
  }

  private stepKey(runId: string, stepId: string): string {
    return `${runId}\u0000${stepId}`;
  }

  private finishTraces(runId: string, finishes: TraceFinish[]): void {
    for (const fin of finishes) {
      const t = this.traces.find((x) => x.id === fin.id && x.runId === runId && x.endedAt === null);
      if (!t) continue;
      t.endedAt = fin.endedAt;
      t.latencyMs = fin.latencyMs;
      t.inputTokens = fin.inputTokens;
      t.outputTokens = fin.outputTokens;
      t.estimatedCostMicros = fin.estimatedCostMicros;
      t.validation = fin.validation;
      t.attributes = clone(fin.attributes);
    }
  }

  private insertTraces(events: TraceEvent[]): void {
    for (const e of events) {
      if (this.traces.some((t) => t.id === e.id)) throw new KernelError("TRACE_DUPLICATE", "Duplicate trace id.", 500);
      if (!this.runs.has(e.runId)) throw new KernelError("FOREIGN_KEY", "Trace run is missing.", 500);
      this.traces.push(clone(e));
    }
  }

  private applySettlement(s: AttemptSettlement, now: number): boolean {
    const a = this.attempts.get(s.attemptId);
    if (!a || a.status !== "RESERVED") return false;
    const cap = this.caps.get(`${a.scope}\u0000${a.utcDay}`);
    if (cap && s.settledMicros !== null) {
      cap.reservedMicros -= a.reservedMicros;
      cap.settledMicros += s.settledMicros;
      cap.version += 1;
    }
    a.status = s.status;
    a.settledMicros = s.settledMicros;
    a.providerRequestId = s.providerRequestId;
    a.settledAt = now;
    return true;
  }

  // -------------------------------------------------------------------------
  // Runs and steps
  // -------------------------------------------------------------------------

  async createRun(input: NewRun, idempotencyKey: string): Promise<CreateRunResult> {
    await this.enter();
    for (const run of this.runs.values()) {
      if (run.ownerSessionId === input.ownerSessionId && run.demoId === input.demoId && run.idempotencyKey === idempotencyKey) {
        return { run: clone(run), created: false };
      }
    }
    if (!this.sessions.has(input.ownerSessionId)) {
      throw new KernelError("FOREIGN_KEY", "Owner session is missing.", 500);
    }
    let active = 0;
    for (const run of this.runs.values()) {
      if (run.ownerSessionId === input.ownerSessionId && ACTIVE.includes(run.state)) active += 1;
    }
    if (active >= input.maxActiveRuns) {
      throw new KernelError("ACTIVE_RUN_LIMIT", "Too many active runs for this session. Finish or wait for one to end.", 429, true);
    }
    const run: RunRecord = {
      id: input.id,
      demoId: input.demoId,
      ownerSessionId: input.ownerSessionId,
      idempotencyKey,
      requestHash: input.requestHash,
      mode: input.mode,
      workflowVersion: input.workflowVersion,
      versions: clone(input.versions),
      input: clone(input.input),
      output: null,
      state: "CREATED",
      nextStepIndex: 0,
      version: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      deadLetterCode: null,
      deadLetterReason: null,
      resumeAfter: null,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      expiresAt: input.expiresAt,
    };
    this.runs.set(run.id, run);
    return { run: clone(run), created: true };
  }

  async getRun(id: string): Promise<RunRecord | null> {
    await this.enter();
    const run = this.runs.get(id);
    return run ? clone(run) : null;
  }

  async getSteps(runId: string): Promise<StepRecord[]> {
    await this.enter();
    return [...this.steps.values()]
      .filter((s) => s.runId === runId)
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(clone);
  }

  async acquireLease(runId: string, expectedVersion: number, token: string, now: number, expiresAt: number): Promise<boolean> {
    await this.enter();
    const run = this.runs.get(runId);
    if (!run || run.version !== expectedVersion) return false;
    if (run.state !== "CREATED" && run.state !== "RUNNING") return false;
    if (run.leaseToken !== null && run.leaseExpiresAt !== null && run.leaseExpiresAt > now) return false;
    run.leaseToken = token;
    run.leaseExpiresAt = expiresAt;
    run.version += 1;
    if (run.state === "CREATED") run.state = "RUNNING";
    run.updatedAt = now;
    return true;
  }

  async beginStep(fence: Fence, step: StepBegin): Promise<boolean> {
    await this.enter();
    if (!this.fenced(fence)) return false;
    const key = this.stepKey(fence.runId, step.stepId);
    const existing = this.steps.get(key);
    if (!existing) {
      for (const s of this.steps.values()) {
        if (s.runId === fence.runId && s.ordinal === step.ordinal) return false;
      }
      this.steps.set(key, {
        runId: fence.runId,
        stepId: step.stepId,
        ordinal: step.ordinal,
        kind: step.kind,
        state: "RUNNING",
        inputHash: step.inputHash,
        output: null,
        outputHash: null,
        attemptCount: 1,
        nextAttemptAt: null,
        startedAt: fence.now,
        endedAt: null,
        lastErrorCode: null,
      });
      return true;
    }
    if (existing.state !== "PENDING" && existing.state !== "RETRY_WAIT") return false;
    existing.state = "RUNNING";
    existing.inputHash = step.inputHash;
    existing.attemptCount += 1;
    existing.nextAttemptAt = null;
    return true;
  }

  async recoverInterrupted(fence: Fence, recoveryTrace: TraceEvent): Promise<RecoveryResult> {
    await this.enter();
    const result: RecoveryResult = { interruptedTraces: 0, unknownAttempts: 0, resetSteps: 0 };
    if (!this.fenced(fence)) return result;
    for (const t of this.traces) {
      if (t.runId === fence.runId && t.endedAt === null) {
        t.endedAt = fence.now;
        t.latencyMs = null;
        t.attributes = { ...(t.attributes as Record<string, Json>), status: "INTERRUPTED", usage: "UNKNOWN" };
        result.interruptedTraces += 1;
      }
    }
    for (const a of this.attempts.values()) {
      if (a.runId === fence.runId && a.status === "RESERVED") {
        a.status = "UNKNOWN";
        a.settledAt = fence.now;
        result.unknownAttempts += 1;
      }
    }
    for (const s of this.steps.values()) {
      if (s.runId === fence.runId && s.state === "RUNNING") {
        s.state = "PENDING";
        s.lastErrorCode = "INTERRUPTED";
        result.resetSteps += 1;
      }
    }
    if (result.interruptedTraces + result.unknownAttempts + result.resetSteps > 0) {
      this.insertTraces([recoveryTrace]);
    }
    return result;
  }

  async checkpoint(c: CheckpointCommit): Promise<boolean> {
    await this.enter();
    const run = this.fenced(c.fence);
    if (!run) return false;
    const step = this.steps.get(this.stepKey(run.id, c.stepId));
    if (!step || step.state !== "RUNNING") return false;
    if (c.proposal && [...this.approvals.values()].some((a) => a.runId === run.id)) return false;
    // All checks passed: apply every write.
    step.state = c.stepState;
    step.output = clone(c.output);
    step.outputHash = c.outputHash;
    step.nextAttemptAt = c.nextAttemptAt;
    step.lastErrorCode = c.lastErrorCode;
    if (c.stepState === "COMPLETED") step.endedAt = c.fence.now;
    this.finishTraces(run.id, c.traceFinish);
    this.insertTraces(c.traceInsert);
    if (c.settlement) this.applySettlement(c.settlement, c.fence.now);
    if (c.proposal) {
      this.approvals.set(c.proposal.approvalId, {
        id: c.proposal.approvalId,
        runId: run.id,
        revision: 1,
        proposal: clone(c.proposal.proposal),
        proposalHash: c.proposal.proposalHash,
        state: "PENDING",
        decidedBy: null,
        reason: null,
        createdAt: c.fence.now,
        decidedAt: null,
      });
    }
    run.state = c.nextState;
    if (c.stepState === "COMPLETED") run.nextStepIndex += 1;
    if (c.runOutput !== null) run.output = clone(c.runOutput);
    run.resumeAfter = c.nextAttemptAt;
    run.version += 1;
    run.leaseToken = null;
    run.leaseExpiresAt = null;
    run.updatedAt = c.fence.now;
    return true;
  }

  async releaseLease(runId: string, token: string): Promise<void> {
    await this.enter();
    const run = this.runs.get(runId);
    if (run && run.leaseToken === token) {
      run.leaseToken = null;
      run.leaseExpiresAt = null;
      run.version += 1;
    }
  }

  async markDeadLetter(c: DeadLetterCommit): Promise<boolean> {
    await this.enter();
    const run = this.fenced(c.fence);
    if (!run) return false;
    const step = this.steps.get(this.stepKey(run.id, c.stepId));
    if (step) {
      step.state = "DEAD_LETTER";
      step.lastErrorCode = c.code;
      step.endedAt = c.fence.now;
      step.nextAttemptAt = null;
    }
    this.finishTraces(run.id, c.traceFinish);
    this.insertTraces(c.traceInsert);
    if (c.settlement) this.applySettlement(c.settlement, c.fence.now);
    run.state = "DEAD_LETTER";
    run.deadLetterCode = c.code;
    run.deadLetterReason = c.reason;
    run.resumeAfter = null;
    run.version += 1;
    run.leaseToken = null;
    run.leaseExpiresAt = null;
    run.updatedAt = c.fence.now;
    return true;
  }

  async reopenDeadLetter(runId: string, expectedVersion: number, _actor: Actor, now: number, trace: TraceEvent): Promise<boolean> {
    await this.enter();
    const run = this.runs.get(runId);
    if (!run || run.state !== "DEAD_LETTER" || run.version !== expectedVersion) return false;
    for (const s of this.steps.values()) {
      if (s.runId === runId && s.ordinal === run.nextStepIndex && s.state === "DEAD_LETTER") {
        s.state = "PENDING";
        s.startedAt = now;
        s.endedAt = null;
        s.nextAttemptAt = null;
      }
    }
    run.state = "RUNNING";
    run.deadLetterCode = null;
    run.deadLetterReason = null;
    run.resumeAfter = null;
    run.version += 1;
    run.updatedAt = now;
    this.insertTraces([trace]);
    return true;
  }

  async getTraces(runId: string): Promise<TraceEvent[]> {
    await this.enter();
    return this.traces
      .filter((t) => t.runId === runId)
      .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(clone);
  }

  // -------------------------------------------------------------------------
  // Approvals and simulated downstream
  // -------------------------------------------------------------------------

  async getApproval(id: string): Promise<ApprovalRecord | null> {
    await this.enter();
    const a = this.approvals.get(id);
    return a ? clone(a) : null;
  }

  async getApprovalForRun(runId: string): Promise<ApprovalRecord | null> {
    await this.enter();
    for (const a of this.approvals.values()) if (a.runId === runId) return clone(a);
    return null;
  }

  async listPendingApprovals(limit: number): Promise<ApprovalRecord[]> {
    await this.enter();
    return [...this.approvals.values()]
      .filter((a) => a.state === "PENDING")
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(clone);
  }

  async decideApproval(c: DecisionCommit): Promise<boolean> {
    await this.enter();
    const a = this.approvals.get(c.approvalId);
    if (!a || a.state !== "PENDING" || a.revision !== c.expectedRevision || a.proposalHash !== c.expectedProposalHash) {
      return false;
    }
    const run = this.runs.get(a.runId);
    if (!run || run.state !== "WAITING_APPROVAL") return false;
    if (!this.sessions.has(c.decidedBy)) throw new KernelError("FOREIGN_KEY", "Decider session is missing.", 500);
    a.state = c.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    a.revision += 1;
    a.decidedBy = c.decidedBy;
    a.reason = c.reason;
    a.decidedAt = c.now;
    run.state = c.decision === "APPROVE" ? "RUNNING" : "REJECTED";
    run.version += 1;
    run.updatedAt = c.now;
    this.insertTraces([c.trace]);
    return true;
  }

  async commitSimulation(c: SimulationCommit): Promise<"WRITTEN" | "ALREADY_WRITTEN" | "NOT_APPROVED" | "FENCED"> {
    await this.enter();
    if (this.simulated.has(c.fence.runId)) return "ALREADY_WRITTEN";
    const run = this.fenced(c.fence);
    if (!run) return "FENCED";
    const approval = [...this.approvals.values()].find((a) => a.runId === run.id);
    if (!approval || approval.state !== "APPROVED" || approval.proposalHash !== c.expectedProposalHash) {
      return "NOT_APPROVED";
    }
    const step = this.steps.get(this.stepKey(run.id, c.stepId));
    if (!step || step.state !== "RUNNING") return "FENCED";
    this.simulated.set(run.id, {
      id: c.recordId,
      runId: run.id,
      approvalId: approval.id,
      synthetic: true,
      target: "demo-system",
      payload: clone(c.payload),
      createdAt: c.fence.now,
    });
    step.state = "COMPLETED";
    step.output = clone(c.output);
    step.outputHash = c.outputHash;
    step.endedAt = c.fence.now;
    this.insertTraces(c.traceInsert);
    run.state = "SUCCEEDED";
    run.nextStepIndex += 1;
    run.version += 1;
    run.leaseToken = null;
    run.leaseExpiresAt = null;
    run.resumeAfter = null;
    run.updatedAt = c.fence.now;
    return "WRITTEN";
  }

  async getSimulatedRecord(runId: string): Promise<SimulatedRecord | null> {
    await this.enter();
    const r = this.simulated.get(runId);
    return r ? clone(r) : null;
  }

  async listSimulatedRecords(): Promise<SimulatedRecord[]> {
    await this.enter();
    return [...this.simulated.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(clone);
  }

  // -------------------------------------------------------------------------
  // Budget ledger and rate limits
  // -------------------------------------------------------------------------

  async reserveAttempt(row: ReservationRow): Promise<ReservationOutcome> {
    await this.enter();
    if (!this.fenced(row.fence)) return "FENCED";
    for (const a of this.attempts.values()) {
      if (a.runId === row.runId && a.stepId === row.stepId && a.attempt === row.attempt) return "FENCED";
    }
    if (row.charge) {
      for (const a of this.attempts.values()) {
        if (a.scope === row.scope && a.utcDay === row.utcDay && a.status === "OVER_BOUND") return "INCIDENT";
      }
      const key = `${row.scope}\u0000${row.utcDay}`;
      let cap = this.caps.get(key);
      if (!cap) {
        cap = {
          scope: row.scope,
          utcDay: row.utcDay,
          requestLimit: row.requestLimit,
          dollarLimitMicros: row.dollarLimitMicros,
          requestsUsed: 0,
          reservedMicros: 0,
          settledMicros: 0,
          version: 1,
        };
        this.caps.set(key, cap);
      }
      if (cap.requestsUsed + 1 > cap.requestLimit) return "REQUEST_CAP";
      if (cap.settledMicros + cap.reservedMicros + row.reservedMicros > cap.dollarLimitMicros) return "DOLLAR_CAP";
      cap.requestsUsed += 1;
      cap.reservedMicros += row.reservedMicros;
      cap.version += 1;
    }
    this.attempts.set(row.attemptId, {
      id: row.attemptId,
      runId: row.runId,
      stepId: row.stepId,
      attempt: row.attempt,
      scope: row.scope,
      utcDay: row.utcDay,
      provider: row.provider,
      model: row.model,
      status: "RESERVED",
      reservedMicros: row.charge ? row.reservedMicros : 0,
      settledMicros: null,
      pricingVersion: row.pricingVersion,
      providerRequestId: null,
      createdAt: row.now,
      settledAt: null,
    });
    this.insertTraces([row.openTrace]);
    return "ADMITTED";
  }

  async settleAttempt(settlement: AttemptSettlement, now: number): Promise<boolean> {
    await this.enter();
    return this.applySettlement(settlement, now);
  }

  async getAttempts(runId: string, stepId: string): Promise<ProviderAttemptRecord[]> {
    await this.enter();
    return [...this.attempts.values()]
      .filter((a) => a.runId === runId && a.stepId === stepId)
      .sort((a, b) => a.attempt - b.attempt)
      .map(clone);
  }

  async getAttempt(id: string): Promise<ProviderAttemptRecord | null> {
    await this.enter();
    const a = this.attempts.get(id);
    return a ? clone(a) : null;
  }

  async getCap(scope: string, utcDay: string): Promise<CapRecord | null> {
    await this.enter();
    const c = this.caps.get(`${scope}\u0000${utcDay}`);
    return c ? clone(c) : null;
  }

  async consumeRateLimit(keyHash: string, windowStart: number, limit: number, expiresAt: number): Promise<RateResult> {
    await this.enter();
    const key = `${keyHash}\u0000${windowStart}`;
    const bucket = this.rate.get(key);
    if (!bucket) {
      if (limit < 1) return { allowed: false, count: 0 };
      this.rate.set(key, { count: 1, expiresAt });
      return { allowed: true, count: 1 };
    }
    if (bucket.count >= limit) return { allowed: false, count: bucket.count };
    bucket.count += 1;
    return { allowed: true, count: bucket.count };
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async createSession(session: SessionRecord): Promise<void> {
    await this.enter();
    for (const s of this.sessions.values()) {
      if (s.tokenHash === session.tokenHash) throw new KernelError("SESSION_CONFLICT", "Session token collision.", 500);
    }
    this.sessions.set(session.id, clone(session));
  }

  async getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    await this.enter();
    for (const s of this.sessions.values()) if (s.tokenHash === tokenHash) return clone(s);
    return null;
  }

  async revokeSession(id: string, now: number): Promise<void> {
    await this.enter();
    const s = this.sessions.get(id);
    if (s && s.revokedAt === null) s.revokedAt = now;
  }

  async cleanupExpired(now: number, limit: number): Promise<CleanupResult> {
    await this.enter();
    const expired = [...this.runs.values()]
      .filter((r) => r.expiresAt <= now)
      .sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((r) => r.id);
    const gone = new Set(expired);
    for (const id of expired) {
      this.runs.delete(id);
      this.simulated.delete(id);
    }
    for (const [k, s] of this.steps) if (gone.has(s.runId)) this.steps.delete(k);
    for (let i = this.traces.length - 1; i >= 0; i -= 1) if (gone.has((this.traces[i] as TraceEvent).runId)) this.traces.splice(i, 1);
    for (const [k, a] of this.approvals) if (gone.has(a.runId)) this.approvals.delete(k);
    for (const [k, a] of this.attempts) if (gone.has(a.runId)) this.attempts.delete(k);
    let rateBuckets = 0;
    for (const [k, b] of this.rate) {
      if (rateBuckets >= limit) break;
      if (b.expiresAt <= now) {
        this.rate.delete(k);
        rateBuckets += 1;
      }
    }
    let sessions = 0;
    for (const [id, s] of [...this.sessions].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (sessions >= limit) break;
      if (s.expiresAt > now) continue;
      const referenced = [...this.runs.values()].some((r) => r.ownerSessionId === id) || [...this.approvals.values()].some((a) => a.decidedBy === id);
      if (referenced) continue;
      this.sessions.delete(id);
      sessions += 1;
    }
    return { runs: expired.length, sessions, rateBuckets };
  }
}
