// Store interface and persistent record types.
// Both store implementations (memory and D1) provide the same atomic semantics.

import type { Json, Mode, Micros, Role } from "./contracts.ts";

export type RunState =
  | "CREATED"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "SUCCEEDED"
  | "REJECTED"
  | "DEAD_LETTER";

export type StepState = "PENDING" | "RUNNING" | "RETRY_WAIT" | "COMPLETED" | "DEAD_LETTER";

export type StepKind = "deterministic" | "model" | "proposal" | "simulation";

export const RUN_STATES: readonly RunState[] = [
  "CREATED",
  "RUNNING",
  "WAITING_APPROVAL",
  "SUCCEEDED",
  "REJECTED",
  "DEAD_LETTER",
];

export const TERMINAL_STATES: readonly RunState[] = ["SUCCEEDED", "REJECTED"];

/** Every permitted run transition (section 4). Anything else is rejected. */
export const RUN_TRANSITIONS: readonly (readonly [RunState, RunState])[] = [
  ["CREATED", "RUNNING"],
  ["RUNNING", "WAITING_APPROVAL"],
  ["WAITING_APPROVAL", "RUNNING"],
  ["WAITING_APPROVAL", "REJECTED"],
  ["RUNNING", "SUCCEEDED"],
  ["CREATED", "DEAD_LETTER"],
  ["RUNNING", "DEAD_LETTER"],
  ["DEAD_LETTER", "RUNNING"],
];

export function canTransition(from: RunState, to: RunState): boolean {
  return RUN_TRANSITIONS.some(([a, b]) => a === from && b === to);
}

export interface Clock {
  now(): number;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface Actor {
  sessionId: string;
  role: Role;
  expiresAt: number;
}

export interface RunRecord {
  id: string;
  demoId: string;
  ownerSessionId: string;
  idempotencyKey: string;
  requestHash: string;
  mode: Mode;
  workflowVersion: number;
  versions: Json;
  input: Json;
  output: Json | null;
  state: RunState;
  nextStepIndex: number;
  version: number;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  deadLetterCode: string | null;
  deadLetterReason: string | null;
  resumeAfter: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface StepRecord {
  runId: string;
  stepId: string;
  ordinal: number;
  kind: StepKind;
  state: StepState;
  inputHash: string;
  output: Json | null;
  outputHash: string | null;
  attemptCount: number;
  nextAttemptAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  lastErrorCode: string | null;
}

export type TraceKind = "step" | "provider" | "tool" | "approval" | "recovery";
export type TraceValidation = "PASS" | "FAIL" | "NOT_APPLICABLE";

export interface TraceEvent {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: TraceKind;
  startedAt: number;
  endedAt: number | null;
  latencyMs: number | null;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicros: Micros | null;
  reservedCostMicros: Micros;
  pricingVersion: string | null;
  validation: TraceValidation;
  approvalDecision: "APPROVE" | "REJECT" | null;
  attributes: Json;
}

/** Fields written when an open trace is finalized. */
export interface TraceFinish {
  id: string;
  endedAt: number;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicros: Micros | null;
  validation: TraceValidation;
  attributes: Json;
}

export type ApprovalState = "PENDING" | "APPROVED" | "REJECTED";

export interface ApprovalRecord {
  id: string;
  runId: string;
  revision: number;
  proposal: Json;
  proposalHash: string;
  state: ApprovalState;
  decidedBy: string | null;
  reason: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface SimulatedRecord {
  id: string;
  runId: string;
  approvalId: string;
  synthetic: true;
  target: "demo-system";
  payload: Json;
  createdAt: number;
}

export interface SessionRecord {
  id: string;
  tokenHash: string;
  role: Role;
  csrfHash: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export type AttemptStatus =
  | "RESERVED"
  | "SUCCEEDED"
  | "INVALID_OUTPUT"
  | "OVER_BOUND"
  | "FAILED_TRANSIENT"
  | "FAILED_CONFIG"
  | "FAILED_REQUEST"
  | "UNKNOWN";

export interface ProviderAttemptRecord {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  scope: string;
  utcDay: string;
  provider: string;
  model: string;
  status: AttemptStatus;
  reservedMicros: Micros;
  settledMicros: Micros | null;
  pricingVersion: string;
  providerRequestId: string | null;
  createdAt: number;
  settledAt: number | null;
}

export interface CapRecord {
  scope: string;
  utcDay: string;
  requestLimit: number;
  dollarLimitMicros: Micros;
  requestsUsed: number;
  reservedMicros: Micros;
  settledMicros: Micros;
  version: number;
}

// ---------------------------------------------------------------------------
// Commit shapes
// ---------------------------------------------------------------------------

/** Identifies the current lease holder; every fenced write checks all three. */
export interface Fence {
  runId: string;
  leaseToken: string;
  version: number;
  now: number;
}

export interface NewRun {
  id: string;
  demoId: string;
  ownerSessionId: string;
  requestHash: string;
  mode: Mode;
  workflowVersion: number;
  versions: Json;
  input: Json;
  createdAt: number;
  expiresAt: number;
  maxActiveRuns: number;
}

export interface CreateRunResult {
  run: RunRecord;
  created: boolean;
}

export interface StepBegin {
  stepId: string;
  ordinal: number;
  kind: StepKind;
  inputHash: string;
}

/** Outcome of one attempt: settles a reservation conditionally on RESERVED. */
export interface AttemptSettlement {
  attemptId: string;
  status: Exclude<AttemptStatus, "RESERVED">;
  /** null retains the full reservation (unknown usage). */
  settledMicros: Micros | null;
  providerRequestId: string | null;
}

export interface CheckpointCommit {
  fence: Fence;
  stepId: string;
  /** COMPLETED moves the cursor; RETRY_WAIT keeps it. */
  stepState: "COMPLETED" | "RETRY_WAIT";
  output: Json | null;
  outputHash: string | null;
  nextAttemptAt: number | null;
  lastErrorCode: string | null;
  traceFinish: TraceFinish[];
  traceInsert: TraceEvent[];
  settlement: AttemptSettlement | null;
  nextState: "RUNNING" | "WAITING_APPROVAL" | "SUCCEEDED";
  runOutput: Json | null;
  proposal: { approvalId: string; proposal: Json; proposalHash: string } | null;
}

export interface DeadLetterCommit {
  fence: Fence;
  stepId: string;
  code: string;
  reason: string;
  traceFinish: TraceFinish[];
  traceInsert: TraceEvent[];
  settlement: AttemptSettlement | null;
}

export interface RecoveryResult {
  interruptedTraces: number;
  unknownAttempts: number;
  resetSteps: number;
}

export interface DecisionCommit {
  approvalId: string;
  expectedRevision: number;
  expectedProposalHash: string;
  decision: "APPROVE" | "REJECT";
  decidedBy: string;
  reason: string;
  now: number;
  trace: TraceEvent;
}

export interface SimulationCommit {
  fence: Fence;
  stepId: string;
  recordId: string;
  expectedProposalHash: string;
  payload: Json;
  output: Json;
  outputHash: string;
  traceInsert: TraceEvent[];
}

export interface ReservationRow {
  attemptId: string;
  runId: string;
  stepId: string;
  attempt: number;
  scope: string;
  utcDay: string;
  provider: string;
  model: string;
  reservedMicros: Micros;
  pricingVersion: string;
  requestLimit: number;
  dollarLimitMicros: Micros;
  now: number;
  /** When false the attempt is ledgered without touching caps (REPLAY). */
  charge: boolean;
  openTrace: TraceEvent;
  fence: Fence;
}

export type ReservationOutcome = "ADMITTED" | "REQUEST_CAP" | "DOLLAR_CAP" | "INCIDENT" | "FENCED";

export interface CleanupResult {
  runs: number;
  sessions: number;
  rateBuckets: number;
}

export interface RateResult {
  allowed: boolean;
  count: number;
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface StateStore {
  createRun(input: NewRun, idempotencyKey: string): Promise<CreateRunResult>;
  getRun(id: string): Promise<RunRecord | null>;
  getSteps(runId: string): Promise<StepRecord[]>;
  acquireLease(runId: string, expectedVersion: number, token: string, now: number, expiresAt: number): Promise<boolean>;
  checkpoint(commit: CheckpointCommit): Promise<boolean>;
  releaseLease(runId: string, token: string): Promise<void>;
  markDeadLetter(commit: DeadLetterCommit): Promise<boolean>;
  reopenDeadLetter(runId: string, expectedVersion: number, actor: Actor, now: number, trace: TraceEvent): Promise<boolean>;
  getTraces(runId: string): Promise<TraceEvent[]>;

  /** Fenced: inserts or restarts the step row as RUNNING. */
  beginStep(fence: Fence, step: StepBegin): Promise<boolean>;
  /** Fenced: closes abandoned traces and attempts after a crash. */
  recoverInterrupted(fence: Fence, recoveryTrace: TraceEvent): Promise<RecoveryResult>;

  // Approvals and simulated downstream
  getApproval(id: string): Promise<ApprovalRecord | null>;
  getApprovalForRun(runId: string): Promise<ApprovalRecord | null>;
  listPendingApprovals(limit: number): Promise<ApprovalRecord[]>;
  decideApproval(commit: DecisionCommit): Promise<boolean>;
  commitSimulation(commit: SimulationCommit): Promise<"WRITTEN" | "ALREADY_WRITTEN" | "NOT_APPROVED" | "FENCED">;
  getSimulatedRecord(runId: string): Promise<SimulatedRecord | null>;
  listSimulatedRecords(): Promise<SimulatedRecord[]>;

  // Budget ledger and rate limits
  reserveAttempt(row: ReservationRow): Promise<ReservationOutcome>;
  settleAttempt(settlement: AttemptSettlement, now: number): Promise<boolean>;
  getAttempts(runId: string, stepId: string): Promise<ProviderAttemptRecord[]>;
  getAttempt(id: string): Promise<ProviderAttemptRecord | null>;
  getCap(scope: string, utcDay: string): Promise<CapRecord | null>;
  consumeRateLimit(keyHash: string, windowStart: number, limit: number, expiresAt: number): Promise<RateResult>;

  // Sessions
  createSession(session: SessionRecord): Promise<void>;
  getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  revokeSession(id: string, now: number): Promise<void>;

  /** Bounded deletion of expired runs (with their rows), rate buckets, and unreferenced sessions. */
  cleanupExpired(now: number, limit: number): Promise<CleanupResult>;
}
