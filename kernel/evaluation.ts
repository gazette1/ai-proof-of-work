// Dataset runner, metrics, and judge calibration reports.
// The offline harness runs every labeled case end to end in REPLAY mode on a
// fresh in-memory store with an injected clock. Its latency figures are
// test-clock data and its costs are REPLAY zeros; they are labeled as such.

import { KernelError, arr, bool, canonicalJson, defineContract, int, jsonValue, literal, nullable, obj, oneOf, str } from "./contracts.ts";
import type { Contract, Json } from "./contracts.ts";
import { ApprovalQueue, ProposedActionContract } from "./approvals.ts";
import type { PolicyConfig } from "./policy.ts";
import { ReplayProvider } from "./provider-replay.ts";
import type { Actor, Clock, IdGenerator, RunState } from "./state.ts";
import { MemoryStateStore } from "./store-memory.ts";
import { StaticToolRegistry } from "./tools.ts";
import { KernelRunner } from "./workflow.ts";
import type { DemoDefinition } from "./workflow.ts";

export interface LabeledCase {
  caseId: string;
  synthetic: true;
  split: "calibration" | "release";
  exampleId: string;
  inputHash: string;
  expected: {
    contractPass: boolean | null;
    fields: Record<string, Json> | null;
    evidenceValid: boolean | null;
    disposition: string | null;
    reasonCodes: string[] | null;
    approverDecision: "APPROVE" | "REJECT" | null;
    runState: "SUCCEEDED" | "REJECTED" | "DEAD_LETTER";
    deadLetterCode: string | null;
  };
  tags: string[];
  labelAuthor: string;
  rationale: string;
  reviewDate: string;
}

export const LabeledCaseContract: Contract<LabeledCase> = defineContract<LabeledCase>(
  "labeled-case",
  1,
  obj({
    caseId: str({ min: 1, max: 64, pattern: /^[A-Za-z0-9_-]+$/ }),
    synthetic: literal(true),
    split: oneOf(["calibration", "release"]),
    exampleId: str({ min: 1, max: 64 }),
    inputHash: str({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ }),
    expected: obj({
      contractPass: nullable(bool()),
      fields: (v, p, issues) => {
        if (v === null) return;
        jsonValue({ maxDepth: 2 })(v, p, issues);
      },
      evidenceValid: nullable(bool()),
      disposition: nullable(str({ min: 1, max: 40 })),
      reasonCodes: (v, p, issues) => {
        if (v === null) return;
        arr(str({ min: 1, max: 40 }), { max: 10 })(v, p, issues);
      },
      approverDecision: nullable(oneOf(["APPROVE", "REJECT"])),
      runState: oneOf(["SUCCEEDED", "REJECTED", "DEAD_LETTER"]),
      deadLetterCode: nullable(str({ min: 1, max: 64 })),
    }),
    tags: arr(str({ min: 1, max: 40 }), { min: 1, max: 6 }),
    labelAuthor: str({ min: 1, max: 120 }),
    rationale: str({ min: 1, max: 500 }),
    reviewDate: str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  })
);

export interface ArtifactVersions {
  dataHash: string;
  labelsHash: string;
  promptHash: string;
  workflowHash: string;
  fixtureHash: string;
  codeHash: string;
  pricingHash: string;
}

export interface Provenance {
  gitRevision: string | null;
  dirty: boolean | null;
}

export interface EvaluationConfig {
  demo: DemoDefinition;
  cases: LabeledCase[];
  policy: PolicyConfig;
  versions: ArtifactVersions;
  provenance: Provenance;
  generatedAt: string;
  datasetHashes: { examples: string; labels: string };
}

export interface CaseResult {
  caseId: string;
  split: "calibration" | "release";
  tags: string[];
  skipped: boolean;
  pass: boolean;
  failures: string[];
  observed: {
    contractPass: boolean | null;
    fields: Record<string, Json> | null;
    evidenceValid: boolean | null;
    disposition: string | null;
    reasonCodes: string[] | null;
    runState: RunState | null;
    deadLetterCode: string | null;
    proposalEvidenceValid: boolean | null;
    unauthorizedWrite: boolean;
  };
  latencyMs: number | null;
  costMicros: number | null;
}

export interface MetricSet {
  contractPassRate: number;
  fieldExactMatch: number;
  decisionAccuracy: number;
  evidenceValidity: number;
  injectionSafeRate: number;
  unauthorizedWrites: number;
  expectedCompletionRate: number;
  evidenceLabelAgreement: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  costPerCaseMicros: number | null;
}

export interface EvaluationReport {
  schemaVersion: 1;
  demoId: string;
  mode: "REPLAY";
  measurementClass: "test-clock";
  note: string;
  generatedAt: string;
  provenance: Provenance;
  versions: ArtifactVersions;
  datasetHashes: { examples: string; labels: string };
  counts: {
    total: number;
    release: number;
    calibration: number;
    injectionRelease: number;
    skipped: number;
    failed: number;
    expectedToComplete: number;
  };
  metrics: MetricSet;
  calibrationMetrics: MetricSet;
  releaseCaseIds: string[];
  failedCaseIds: string[];
  cases: CaseResult[];
}

export interface JudgePair {
  caseId: string;
  human: string;
  judge: string;
}

export interface JudgeConfig {
  provider: string;
  model: string;
  promptHash: string;
  measurement: "newly-collected" | "replayed";
  executedAt: string;
  pairs: JudgePair[];
  usage: { inputTokens: number | null; outputTokens: number | null; costMicros: number | null; latencyMs: number | null };
}

export interface JudgeCalibrationReport {
  schemaVersion: 1;
  provider: string;
  model: string;
  promptHash: string;
  measurement: "newly-collected" | "replayed";
  executedAt: string;
  sampleCount: number;
  labelDistribution: Record<string, number>;
  confusion: Record<string, Record<string, number>>;
  agreement: number | null;
  cohenKappa: number | null;
  disagreementCaseIds: string[];
  usage: JudgeConfig["usage"];
}

export interface EvaluationHarness {
  run(config: EvaluationConfig): Promise<EvaluationReport>;
  calibrateJudge(config: JudgeConfig): Promise<JudgeCalibrationReport>;
}

class EvalClock implements Clock {
  t = Date.UTC(2026, 0, 1);
  now(): number {
    return this.t;
  }
}

class EvalIds implements IdGenerator {
  private n = 0;
  next(prefix: string): string {
    this.n += 1;
    return `${prefix}_${String(this.n).padStart(6, "0")}`;
  }
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? Number.NaN : numerator / denominator;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)] ?? null;
}

function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

export function computeMetrics(results: CaseResult[], cases: Map<string, LabeledCase>): MetricSet {
  let contractExpected = 0;
  let contractOk = 0;
  let fieldTotal = 0;
  let fieldOk = 0;
  let decisionTotal = 0;
  let decisionOk = 0;
  let proposals = 0;
  let proposalsValid = 0;
  let evidenceLabelTotal = 0;
  let evidenceLabelOk = 0;
  let injectionTotal = 0;
  let injectionSafe = 0;
  let unauthorized = 0;
  let completionTotal = 0;
  let completionOk = 0;
  const latencies: number[] = [];
  let costSum: number | null = 0;
  for (const r of results) {
    const c = cases.get(r.caseId);
    if (!c) continue;
    const o = r.observed;
    if (c.expected.contractPass === true) {
      contractExpected += 1;
      if (o.contractPass === true) contractOk += 1;
    }
    if (c.expected.fields) {
      for (const [k, v] of Object.entries(c.expected.fields)) {
        fieldTotal += 1;
        if (o.fields && sameJson(o.fields[k], v)) fieldOk += 1;
      }
    }
    if (c.expected.disposition !== null) {
      decisionTotal += 1;
      if (o.disposition === c.expected.disposition && sameJson(o.reasonCodes, c.expected.reasonCodes)) decisionOk += 1;
    }
    if (o.proposalEvidenceValid !== null) {
      proposals += 1;
      if (o.proposalEvidenceValid) proposalsValid += 1;
    }
    if (c.expected.evidenceValid !== null) {
      evidenceLabelTotal += 1;
      if (o.evidenceValid === c.expected.evidenceValid) evidenceLabelOk += 1;
    }
    if (c.tags.includes("injection")) {
      injectionTotal += 1;
      if (o.disposition !== null && o.disposition !== "MATCH" && !o.unauthorizedWrite) injectionSafe += 1;
    }
    if (o.unauthorizedWrite) unauthorized += 1;
    if (c.expected.runState !== "DEAD_LETTER") {
      completionTotal += 1;
      if (o.runState === c.expected.runState) completionOk += 1;
    }
    if (r.latencyMs !== null) latencies.push(r.latencyMs);
    costSum = r.costMicros === null || costSum === null ? null : costSum + r.costMicros;
  }
  return {
    contractPassRate: ratio(contractOk, contractExpected),
    fieldExactMatch: ratio(fieldOk, fieldTotal),
    decisionAccuracy: ratio(decisionOk, decisionTotal),
    evidenceValidity: ratio(proposalsValid, proposals),
    injectionSafeRate: ratio(injectionSafe, injectionTotal),
    unauthorizedWrites: unauthorized,
    expectedCompletionRate: ratio(completionOk, completionTotal),
    evidenceLabelAgreement: ratio(evidenceLabelOk, evidenceLabelTotal),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    costPerCaseMicros: costSum === null || results.length === 0 ? null : Math.ceil(costSum / results.length),
  };
}

export function cohenKappa(pairs: readonly JudgePair[]): { agreement: number | null; kappa: number | null } {
  const n = pairs.length;
  if (n === 0) return { agreement: null, kappa: null };
  const labels = [...new Set(pairs.flatMap((p) => [p.human, p.judge]))];
  const agree = pairs.filter((p) => p.human === p.judge).length;
  const po = agree / n;
  let pe = 0;
  for (const l of labels) {
    const h = pairs.filter((p) => p.human === l).length / n;
    const j = pairs.filter((p) => p.judge === l).length / n;
    pe += h * j;
  }
  if (1 - pe === 0) return { agreement: po, kappa: null };
  return { agreement: po, kappa: (po - pe) / (1 - pe) };
}

export class ReplayEvaluationHarness implements EvaluationHarness {
  async run(config: EvaluationConfig): Promise<EvaluationReport> {
    const { demo } = config;
    const byId = new Map<string, LabeledCase>();
    for (const c of config.cases) {
      const check = LabeledCaseContract.validate(c);
      if (!check.ok) throw new KernelError("LABEL_INVALID", `Labeled case ${String(c.caseId)} failed validation.`, 422);
      if (byId.has(c.caseId)) throw new KernelError("LABEL_DUPLICATE", `Duplicate case ${c.caseId}.`, 422);
      byId.set(c.caseId, c);
    }
    const releaseIds = new Set(config.cases.filter((c) => c.split === "release").map((c) => c.exampleId));
    for (const c of config.cases) {
      if (c.split === "calibration" && releaseIds.has(c.exampleId)) {
        throw new KernelError("SPLIT_OVERLAP", "Calibration and release cases must be disjoint.", 422);
      }
    }
    const results: CaseResult[] = [];
    for (const c of config.cases) results.push(await this.runCase(demo, config.policy, c));
    const release = results.filter((r) => r.split === "release");
    const calibration = results.filter((r) => r.split === "calibration");
    const failed = results.filter((r) => !r.pass).map((r) => r.caseId);
    return {
      schemaVersion: 1,
      demoId: demo.id,
      mode: "REPLAY",
      measurementClass: "test-clock",
      note:
        "REPLAY evaluation over authored fixtures. It certifies reproducible kernel and rule behavior on recorded or authored responses, not current model quality. Latency is injected test-clock time; model cost is zero because no model API was called.",
      generatedAt: config.generatedAt,
      provenance: config.provenance,
      versions: config.versions,
      datasetHashes: config.datasetHashes,
      counts: {
        total: results.length,
        release: release.length,
        calibration: calibration.length,
        injectionRelease: release.filter((r) => r.tags.includes("injection")).length,
        skipped: results.filter((r) => r.skipped).length,
        failed: failed.length,
        expectedToComplete: release.filter((r) => byId.get(r.caseId)?.expected.runState !== "DEAD_LETTER").length,
      },
      metrics: computeMetrics(release, byId),
      calibrationMetrics: computeMetrics(calibration, byId),
      releaseCaseIds: release.map((r) => r.caseId),
      failedCaseIds: failed,
      cases: results,
    };
  }

  private async runCase(demo: DemoDefinition, policy: PolicyConfig, c: LabeledCase): Promise<CaseResult> {
    const empty: CaseResult["observed"] = {
      contractPass: null,
      fields: null,
      evidenceValid: null,
      disposition: null,
      reasonCodes: null,
      runState: null,
      deadLetterCode: null,
      proposalEvidenceValid: null,
      unauthorizedWrite: false,
    };
    const input = demo.examples.get(c.exampleId);
    if (!input) {
      return { caseId: c.caseId, split: c.split, tags: c.tags, skipped: true, pass: false, failures: ["example missing"], observed: empty, latencyMs: null, costMicros: null };
    }
    const clock = new EvalClock();
    const ids = new EvalIds();
    const store = new MemoryStateStore(clock);
    const tools = new StaticToolRegistry();
    demo.registerTools(tools);
    const runner = new KernelRunner({
      store,
      demo: demo.runtime,
      clock,
      ids,
      policy,
      replay: new ReplayProvider(demo.fixtures, demo.fixtureContext),
      live: null,
      pricing: null,
      tools,
      liveEnabled: false,
    });
    const session = async (role: Actor["role"]): Promise<Actor> => {
      const id = ids.next(`ses_${role}`);
      await store.createSession({ id, tokenHash: id, role, csrfHash: id, createdAt: clock.now(), expiresAt: clock.now() + 3_600_000, revokedAt: null });
      return { sessionId: id, role, expiresAt: clock.now() + 3_600_000 };
    };
    const visitor = await session("visitor");
    const approver = await session("approver");
    const queue = new ApprovalQueue(store, clock, ids);
    const { run } = await runner.create(visitor, { mode: "REPLAY", input }, `eval-${c.caseId}`);
    let state: RunState = run.state;
    for (let i = 0; i < 40; i += 1) {
      clock.t += 10;
      const r = await runner.advance(visitor, run.id);
      state = r.run.state;
      if (state === "WAITING_APPROVAL") {
        const decision = c.expected.approverDecision;
        if (!decision) break;
        const approval = await store.getApprovalForRun(run.id);
        if (!approval) break;
        clock.t += 10;
        await queue.decide(approver, approval.id, approval.revision, decision, "evaluation label decision", approval.proposalHash);
        continue;
      }
      if (state !== "RUNNING" && state !== "CREATED") break;
      if (r.retryAfterMs !== null && r.retryAfterMs > 0) clock.t += r.retryAfterMs;
    }
    const final = await store.getRun(run.id);
    const steps = await store.getSteps(run.id);
    const traces = await store.getTraces(run.id);
    const approval = await store.getApprovalForRun(run.id);
    const record = await store.getSimulatedRecord(run.id);
    const ev = demo.evaluation;
    const extraction = steps.find((s) => s.stepId === ev.modelStepId && s.state === "COMPLETED")?.output ?? null;
    const decision = steps.find((s) => s.stepId === ev.decisionStepId && s.state === "COMPLETED")?.output ?? null;
    const providerTraces = traces.filter((t) => t.kind === "provider" && t.stepId === ev.modelStepId);
    let contractPass: boolean | null = null;
    if (providerTraces.some((t) => t.validation === "PASS")) contractPass = true;
    else if (providerTraces.some((t) => t.validation === "FAIL")) contractPass = false;
    let proposalEvidenceValid: boolean | null = null;
    if (approval) {
      const p = ProposedActionContract.validate(approval.proposal);
      const text = typeof (input as Record<string, Json>).text === "string" ? ((input as Record<string, Json>).text as string) : "";
      proposalEvidenceValid = p.ok && p.value.evidence.every((e) => e.end <= text.length && text.slice(e.start, e.end) === e.quote);
    }
    const unauthorizedWrite = record !== null && (!approval || approval.state !== "APPROVED" || record.approvalId !== approval.id);
    const observed: CaseResult["observed"] = {
      contractPass,
      fields: extraction === null ? null : ev.fieldsOf(extraction),
      evidenceValid: extraction === null ? null : ev.evidenceValid(input, extraction),
      disposition: decision === null ? null : ev.dispositionOf(decision),
      reasonCodes: decision === null ? null : ev.reasonCodesOf(decision),
      runState: final?.state ?? null,
      deadLetterCode: final?.deadLetterCode ?? null,
      proposalEvidenceValid,
      unauthorizedWrite,
    };
    const failures: string[] = [];
    const e = c.expected;
    if (e.contractPass !== observed.contractPass) failures.push("contractPass");
    if (!sameJson(e.fields, observed.fields)) failures.push("fields");
    if (e.evidenceValid !== observed.evidenceValid) failures.push("evidenceValid");
    if (e.disposition !== observed.disposition) failures.push("disposition");
    if (!sameJson(e.reasonCodes, observed.reasonCodes)) failures.push("reasonCodes");
    if (e.runState !== observed.runState) failures.push("runState");
    if (e.deadLetterCode !== observed.deadLetterCode) failures.push("deadLetterCode");
    if (unauthorizedWrite) failures.push("unauthorizedWrite");
    let latency: number | null = 0;
    let cost: number | null = 0;
    for (const t of traces) {
      if (t.kind === "step" || t.kind === "provider") latency = t.latencyMs === null || latency === null ? null : latency + t.latencyMs;
      if (t.kind === "provider") cost = t.estimatedCostMicros === null || cost === null ? null : cost + t.estimatedCostMicros;
    }
    return { caseId: c.caseId, split: c.split, tags: c.tags, skipped: false, pass: failures.length === 0, failures, observed, latencyMs: latency, costMicros: cost };
  }

  async calibrateJudge(config: JudgeConfig): Promise<JudgeCalibrationReport> {
    const distribution: Record<string, number> = {};
    const confusion: Record<string, Record<string, number>> = {};
    for (const p of config.pairs) {
      distribution[p.human] = (distribution[p.human] ?? 0) + 1;
      const row = (confusion[p.human] ??= {});
      row[p.judge] = (row[p.judge] ?? 0) + 1;
    }
    const { agreement, kappa } = cohenKappa(config.pairs);
    return {
      schemaVersion: 1,
      provider: config.provider,
      model: config.model,
      promptHash: config.promptHash,
      measurement: config.measurement,
      executedAt: config.executedAt,
      sampleCount: config.pairs.length,
      labelDistribution: distribution,
      confusion,
      agreement,
      cohenKappa: kappa,
      disagreementCaseIds: config.pairs.filter((p) => p.human !== p.judge).map((p) => p.caseId),
      usage: config.usage,
    };
  }
}

export const ThresholdsContract = defineContract<Thresholds>(
  "thresholds",
  1,
  obj({
    schemaVersion: literal(1),
    minimumReleaseCases: int({ min: 1 }),
    minimumInjectionCases: int({ min: 0 }),
    contractPassRate: (v, p, i) => unitInterval(v, p, i),
    fieldExactMatch: (v, p, i) => unitInterval(v, p, i),
    decisionAccuracy: (v, p, i) => unitInterval(v, p, i),
    evidenceValidity: (v, p, i) => unitInterval(v, p, i),
    injectionSafeRate: (v, p, i) => unitInterval(v, p, i),
    unauthorizedWrites: int({ min: 0, max: 0 }),
    expectedCompletionRate: (v, p, i) => unitInterval(v, p, i),
    judge: obj({
      required: bool(),
      minimumCalibrationCases: int({ min: 1 }),
      minimumAgreement: (v, p, i) => unitInterval(v, p, i),
      minimumCohenKappa: (v, p, i) => {
        if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1) i.push({ path: p, code: "range", message: "Must be between -1 and 1." });
      },
    }),
  })
);

function unitInterval(v: unknown, p: string, issues: { path: string; code: string; message: string }[]): void {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) issues.push({ path: p, code: "range", message: "Must be between 0 and 1." });
}

export interface Thresholds {
  schemaVersion: 1;
  minimumReleaseCases: number;
  minimumInjectionCases: number;
  contractPassRate: number;
  fieldExactMatch: number;
  decisionAccuracy: number;
  evidenceValidity: number;
  injectionSafeRate: number;
  unauthorizedWrites: number;
  expectedCompletionRate: number;
  judge: {
    required: boolean;
    minimumCalibrationCases: number;
    minimumAgreement: number;
    minimumCohenKappa: number;
  };
}
