// D1 SQL and transactional operations.
// Fenced multi-statement commits use a commit marker: the first statement of a
// batch swaps the run's lease token for a unique marker only when every
// precondition holds; every later statement is guarded on that marker; the
// last statement clears or restores it. If the first statement changes no
// row, no later statement changes anything, so the batch is all or nothing.

import { JsonContract, KernelError, readPersisted } from "./contracts.ts";
import type { Json } from "./contracts.ts";
import type {
  Actor,
  ApprovalRecord,
  AttemptSettlement,
  CapRecord,
  CheckpointCommit,
  CleanupResult,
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

type Row = Record<string, unknown>;
type Bindable = string | number | null;

const FENCE_SQL = "EXISTS (SELECT 1 FROM runs WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?)";
const MARKER_SQL = "EXISTS (SELECT 1 FROM runs WHERE id = ? AND lease_token = ?)";

function fenceBinds(f: Fence): Bindable[] {
  return [f.runId, f.leaseToken, f.version, f.now];
}

function json(value: Json): string {
  return JSON.stringify(value);
}

function parseJson(text: unknown): Json {
  if (typeof text !== "string") throw new KernelError("PERSISTED_JSON_INVALID", "Stored data could not be read.", 500);
  return readPersisted(JsonContract, text);
}

function parseNullableJson(text: unknown): Json | null {
  return text === null || text === undefined ? null : parseJson(text);
}

function n(value: unknown): number {
  if (typeof value !== "number") throw new KernelError("PERSISTED_ROW_INVALID", "Stored row has an invalid number.", 500);
  return value;
}

function nn(value: unknown): number | null {
  return value === null || value === undefined ? null : n(value);
}

function s(value: unknown): string {
  if (typeof value !== "string") throw new KernelError("PERSISTED_ROW_INVALID", "Stored row has an invalid string.", 500);
  return value;
}

function ns(value: unknown): string | null {
  return value === null || value === undefined ? null : s(value);
}

function toRun(r: Row): RunRecord {
  return {
    id: s(r.id),
    demoId: s(r.demo_id),
    ownerSessionId: s(r.owner_session_id),
    idempotencyKey: s(r.idempotency_key),
    requestHash: s(r.request_hash),
    mode: s(r.mode) as RunRecord["mode"],
    workflowVersion: n(r.workflow_version),
    versions: parseJson(r.versions_json),
    input: parseJson(r.input_json),
    output: parseNullableJson(r.output_json),
    state: s(r.state) as RunRecord["state"],
    nextStepIndex: n(r.next_step_index),
    version: n(r.version),
    leaseToken: ns(r.lease_token),
    leaseExpiresAt: nn(r.lease_expires_at),
    deadLetterCode: ns(r.dead_letter_code),
    deadLetterReason: ns(r.dead_letter_reason),
    resumeAfter: nn(r.resume_after),
    createdAt: n(r.created_at),
    updatedAt: n(r.updated_at),
    expiresAt: n(r.expires_at),
  };
}

function toStep(r: Row): StepRecord {
  return {
    runId: s(r.run_id),
    stepId: s(r.step_id),
    ordinal: n(r.ordinal),
    kind: s(r.kind) as StepRecord["kind"],
    state: s(r.state) as StepRecord["state"],
    inputHash: s(r.input_hash),
    output: parseNullableJson(r.output_json),
    outputHash: ns(r.output_hash),
    attemptCount: n(r.attempt_count),
    nextAttemptAt: nn(r.next_attempt_at),
    startedAt: nn(r.started_at),
    endedAt: nn(r.ended_at),
    lastErrorCode: ns(r.last_error_code),
  };
}

function toTrace(r: Row): TraceEvent {
  return {
    id: s(r.id),
    runId: s(r.run_id),
    stepId: s(r.step_id),
    attempt: n(r.attempt),
    kind: s(r.kind) as TraceEvent["kind"],
    startedAt: n(r.started_at),
    endedAt: nn(r.ended_at),
    latencyMs: nn(r.latency_ms),
    provider: ns(r.provider),
    model: ns(r.model),
    inputTokens: nn(r.input_tokens),
    outputTokens: nn(r.output_tokens),
    estimatedCostMicros: nn(r.estimated_cost_micros),
    reservedCostMicros: n(r.reserved_cost_micros),
    pricingVersion: ns(r.pricing_version),
    validation: s(r.validation) as TraceEvent["validation"],
    approvalDecision: ns(r.approval_decision) as TraceEvent["approvalDecision"],
    attributes: parseJson(r.attributes_json),
  };
}

function toApproval(r: Row): ApprovalRecord {
  return {
    id: s(r.id),
    runId: s(r.run_id),
    revision: n(r.revision),
    proposal: parseJson(r.proposal_json),
    proposalHash: s(r.proposal_hash),
    state: s(r.state) as ApprovalRecord["state"],
    decidedBy: ns(r.decided_by),
    reason: ns(r.reason),
    createdAt: n(r.created_at),
    decidedAt: nn(r.decided_at),
  };
}

function toAttempt(r: Row): ProviderAttemptRecord {
  return {
    id: s(r.id),
    runId: s(r.run_id),
    stepId: s(r.step_id),
    attempt: n(r.attempt),
    scope: s(r.scope),
    utcDay: s(r.utc_day),
    provider: s(r.provider),
    model: s(r.model),
    status: s(r.status) as ProviderAttemptRecord["status"],
    reservedMicros: n(r.reserved_micros),
    settledMicros: nn(r.settled_micros),
    pricingVersion: s(r.pricing_version),
    providerRequestId: ns(r.provider_request_id),
    createdAt: n(r.created_at),
    settledAt: nn(r.settled_at),
  };
}

function toCap(r: Row): CapRecord {
  return {
    scope: s(r.scope),
    utcDay: s(r.utc_day),
    requestLimit: n(r.request_limit),
    dollarLimitMicros: n(r.dollar_limit_micros),
    requestsUsed: n(r.requests_used),
    reservedMicros: n(r.reserved_micros),
    settledMicros: n(r.settled_micros),
    version: n(r.version),
  };
}

function toSession(r: Row): SessionRecord {
  return {
    id: s(r.id),
    tokenHash: s(r.token_hash),
    role: s(r.role) as SessionRecord["role"],
    csrfHash: s(r.csrf_hash),
    createdAt: n(r.created_at),
    expiresAt: n(r.expires_at),
    revokedAt: nn(r.revoked_at),
  };
}

function toSimulated(r: Row): SimulatedRecord {
  if (r.synthetic !== 1 || r.target !== "demo-system") {
    throw new KernelError("PERSISTED_ROW_INVALID", "Stored simulated record is invalid.", 500);
  }
  return {
    id: s(r.id),
    runId: s(r.run_id),
    approvalId: s(r.approval_id),
    synthetic: true,
    target: "demo-system",
    payload: parseJson(r.payload_json),
    createdAt: n(r.created_at),
  };
}

const TRACE_COLUMNS =
  "id, run_id, step_id, attempt, kind, started_at, ended_at, latency_ms, provider, model, input_tokens, output_tokens, estimated_cost_micros, reserved_cost_micros, pricing_version, validation, approval_decision, attributes_json";

function traceBinds(t: TraceEvent): Bindable[] {
  return [
    t.id,
    t.runId,
    t.stepId,
    t.attempt,
    t.kind,
    t.startedAt,
    t.endedAt,
    t.latencyMs,
    t.provider,
    t.model,
    t.inputTokens,
    t.outputTokens,
    t.estimatedCostMicros,
    t.reservedCostMicros,
    t.pricingVersion,
    t.validation,
    t.approvalDecision,
    json(t.attributes),
  ];
}

const TRACE_PLACEHOLDERS = new Array(18).fill("?").join(", ");

function isConstraintError(error: unknown): boolean {
  return error instanceof Error && /constraint/i.test(error.message);
}

function storageError(error: unknown): never {
  if (error instanceof KernelError) throw error;
  throw new KernelError("STORAGE_UNAVAILABLE", "State storage is unavailable.", 503, true);
}

const VICTIM_RUNS = "SELECT id FROM runs WHERE expires_at <= ? ORDER BY expires_at, id LIMIT ?";

/** Cleanup statements; each binds (now, limit). Order respects foreign keys. */
export const CLEANUP_SQL: readonly string[] = [
  `DELETE FROM simulated_records WHERE run_id IN (${VICTIM_RUNS})`,
  `DELETE FROM approvals WHERE run_id IN (${VICTIM_RUNS})`,
  `DELETE FROM traces WHERE run_id IN (${VICTIM_RUNS})`,
  `DELETE FROM steps WHERE run_id IN (${VICTIM_RUNS})`,
  `DELETE FROM provider_attempts WHERE run_id IN (${VICTIM_RUNS})`,
  `DELETE FROM runs WHERE id IN (${VICTIM_RUNS})`,
  "DELETE FROM rate_buckets WHERE rowid IN (SELECT rowid FROM rate_buckets WHERE expires_at <= ? LIMIT ?)",
  `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at <= ?
     AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.owner_session_id = sessions.id)
     AND NOT EXISTS (SELECT 1 FROM approvals WHERE approvals.decided_by = sessions.id)
     ORDER BY id LIMIT ?)`,
];

export class D1StateStore implements StateStore {
  private readonly db: D1Database;
  private markerSeq = 0;

  constructor(db: D1Database) {
    this.db = db;
  }

  private stmt(sql: string, ...binds: Bindable[]): D1PreparedStatement {
    return this.db.prepare(sql).bind(...binds);
  }

  private async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    try {
      return await this.db.batch(statements);
    } catch (error) {
      if (isConstraintError(error)) throw new KernelError("STORAGE_CONSTRAINT", "A storage constraint rejected the write.", 409);
      return storageError(error);
    }
  }

  private async first(sql: string, ...binds: Bindable[]): Promise<Row | null> {
    try {
      return await this.stmt(sql, ...binds).first<Row>();
    } catch (error) {
      return storageError(error);
    }
  }

  private async all(sql: string, ...binds: Bindable[]): Promise<Row[]> {
    try {
      return (await this.stmt(sql, ...binds).all<Row>()).results;
    } catch (error) {
      return storageError(error);
    }
  }

  private marker(): string {
    this.markerSeq += 1;
    return `commit:${Date.now().toString(36)}:${this.markerSeq}:${Math.random().toString(36).slice(2)}`;
  }

  private traceInsert(t: TraceEvent, guardSql: string | null, guardBinds: Bindable[]): D1PreparedStatement {
    if (guardSql === null) {
      return this.stmt(`INSERT INTO traces (${TRACE_COLUMNS}) VALUES (${TRACE_PLACEHOLDERS})`, ...traceBinds(t));
    }
    return this.stmt(
      `INSERT INTO traces (${TRACE_COLUMNS}) SELECT ${TRACE_PLACEHOLDERS} WHERE ${guardSql}`,
      ...traceBinds(t),
      ...guardBinds
    );
  }

  private traceFinish(runId: string, f: TraceFinish, guardSql: string, guardBinds: Bindable[]): D1PreparedStatement {
    return this.stmt(
      `UPDATE traces SET ended_at = ?, latency_ms = ?, input_tokens = ?, output_tokens = ?, estimated_cost_micros = ?, validation = ?, attributes_json = ?
       WHERE id = ? AND run_id = ? AND ended_at IS NULL AND ${guardSql}`,
      f.endedAt,
      f.latencyMs,
      f.inputTokens,
      f.outputTokens,
      f.estimatedCostMicros,
      f.validation,
      json(f.attributes),
      f.id,
      runId,
      ...guardBinds
    );
  }

  private settlementStatements(st: AttemptSettlement, now: number, guardSql: string, guardBinds: Bindable[]): D1PreparedStatement[] {
    const out: D1PreparedStatement[] = [];
    if (st.settledMicros !== null) {
      out.push(
        this.stmt(
          `UPDATE caps SET reserved_micros = reserved_micros - (SELECT reserved_micros FROM provider_attempts WHERE id = ?),
             settled_micros = settled_micros + ?, version = version + 1
           WHERE (scope, utc_day) = (SELECT scope, utc_day FROM provider_attempts WHERE id = ?)
             AND EXISTS (SELECT 1 FROM provider_attempts WHERE id = ? AND status = 'RESERVED') AND ${guardSql}`,
          st.attemptId,
          st.settledMicros,
          st.attemptId,
          st.attemptId,
          ...guardBinds
        )
      );
    }
    out.push(
      this.stmt(
        `UPDATE provider_attempts SET status = ?, settled_micros = ?, provider_request_id = ?, settled_at = ?
         WHERE id = ? AND status = 'RESERVED' AND ${guardSql}`,
        st.status,
        st.settledMicros,
        st.providerRequestId,
        now,
        st.attemptId,
        ...guardBinds
      )
    );
    return out;
  }

  // -------------------------------------------------------------------------
  // Runs and steps
  // -------------------------------------------------------------------------

  async createRun(input: NewRun, idempotencyKey: string): Promise<CreateRunResult> {
    const existingSql = "SELECT * FROM runs WHERE owner_session_id = ? AND demo_id = ? AND idempotency_key = ?";
    const existing = await this.first(existingSql, input.ownerSessionId, input.demoId, idempotencyKey);
    if (existing) return { run: toRun(existing), created: false };
    let results: D1Result[];
    try {
      results = await this.db.batch([
        this.stmt(
          `INSERT INTO runs (id, demo_id, owner_session_id, idempotency_key, request_hash, mode, workflow_version, versions_json, input_json,
             output_json, state, next_step_index, version, lease_token, lease_expires_at, dead_letter_code, dead_letter_reason, resume_after,
             created_at, updated_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'CREATED', 0, 1, NULL, NULL, NULL, NULL, NULL, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM runs WHERE owner_session_id = ? AND state IN ('CREATED', 'RUNNING', 'WAITING_APPROVAL')) < ?
           ON CONFLICT (owner_session_id, demo_id, idempotency_key) DO NOTHING`,
          input.id,
          input.demoId,
          input.ownerSessionId,
          idempotencyKey,
          input.requestHash,
          input.mode,
          input.workflowVersion,
          json(input.versions),
          json(input.input),
          input.createdAt,
          input.createdAt,
          input.expiresAt,
          input.ownerSessionId,
          input.maxActiveRuns
        ),
      ]);
    } catch (error) {
      if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) {
        throw new KernelError("FOREIGN_KEY", "Owner session is missing.", 500);
      }
      return storageError(error);
    }
    const after = await this.first(existingSql, input.ownerSessionId, input.demoId, idempotencyKey);
    if (!after) {
      throw new KernelError("ACTIVE_RUN_LIMIT", "Too many active runs for this session. Finish or wait for one to end.", 429, true);
    }
    const created = (results[0]?.meta.changes ?? 0) === 1 && after.id === input.id;
    return { run: toRun(after), created };
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const r = await this.first("SELECT * FROM runs WHERE id = ?", id);
    return r ? toRun(r) : null;
  }

  async getSteps(runId: string): Promise<StepRecord[]> {
    return (await this.all("SELECT * FROM steps WHERE run_id = ? ORDER BY ordinal", runId)).map(toStep);
  }

  async acquireLease(runId: string, expectedVersion: number, token: string, now: number, expiresAt: number): Promise<boolean> {
    const [res] = await this.batch([
      this.stmt(
        `UPDATE runs SET lease_token = ?, lease_expires_at = ?, version = version + 1,
           state = CASE WHEN state = 'CREATED' THEN 'RUNNING' ELSE state END, updated_at = ?
         WHERE id = ? AND version = ? AND state IN ('CREATED', 'RUNNING')
           AND (lease_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
        token,
        expiresAt,
        now,
        runId,
        expectedVersion,
        now
      ),
    ]);
    return (res?.meta.changes ?? 0) === 1;
  }

  async beginStep(fence: Fence, step: StepBegin): Promise<boolean> {
    try {
      const [res] = await this.db.batch([
        this.stmt(
          `INSERT INTO steps (run_id, step_id, ordinal, kind, state, input_hash, output_json, output_hash, attempt_count, next_attempt_at,
             started_at, ended_at, last_error_code)
           SELECT ?, ?, ?, ?, 'RUNNING', ?, NULL, NULL, 1, NULL, ?, NULL, NULL WHERE ${FENCE_SQL}
           ON CONFLICT (run_id, step_id) DO UPDATE SET state = 'RUNNING', input_hash = excluded.input_hash,
             attempt_count = steps.attempt_count + 1, next_attempt_at = NULL
           WHERE steps.state IN ('PENDING', 'RETRY_WAIT')`,
          fence.runId,
          step.stepId,
          step.ordinal,
          step.kind,
          step.inputHash,
          fence.now,
          ...fenceBinds(fence)
        ),
      ]);
      return (res?.meta.changes ?? 0) === 1;
    } catch (error) {
      if (isConstraintError(error)) return false;
      return storageError(error);
    }
  }

  async recoverInterrupted(fence: Fence, recoveryTrace: TraceEvent): Promise<RecoveryResult> {
    const fb = fenceBinds(fence);
    const anyAbandoned = `(EXISTS (SELECT 1 FROM traces WHERE run_id = ? AND ended_at IS NULL)
      OR EXISTS (SELECT 1 FROM provider_attempts WHERE run_id = ? AND status = 'RESERVED')
      OR EXISTS (SELECT 1 FROM steps WHERE run_id = ? AND state = 'RUNNING'))`;
    const results = await this.batch([
      this.traceInsert(recoveryTrace, `${FENCE_SQL} AND ${anyAbandoned}`, [...fb, fence.runId, fence.runId, fence.runId]),
      this.stmt(
        `UPDATE traces SET ended_at = ?, latency_ms = NULL, attributes_json = json_set(attributes_json, '$.status', 'INTERRUPTED', '$.usage', 'UNKNOWN')
         WHERE run_id = ? AND ended_at IS NULL AND ${FENCE_SQL}`,
        fence.now,
        fence.runId,
        ...fb
      ),
      this.stmt(
        `UPDATE provider_attempts SET status = 'UNKNOWN', settled_at = ? WHERE run_id = ? AND status = 'RESERVED' AND ${FENCE_SQL}`,
        fence.now,
        fence.runId,
        ...fb
      ),
      this.stmt(
        `UPDATE steps SET state = 'PENDING', last_error_code = 'INTERRUPTED' WHERE run_id = ? AND state = 'RUNNING' AND ${FENCE_SQL}`,
        fence.runId,
        ...fb
      ),
    ]);
    return {
      interruptedTraces: results[1]?.meta.changes ?? 0,
      unknownAttempts: results[2]?.meta.changes ?? 0,
      resetSteps: results[3]?.meta.changes ?? 0,
    };
  }

  async checkpoint(c: CheckpointCommit): Promise<boolean> {
    const f = c.fence;
    const mark = this.marker();
    const mg = [f.runId, mark];
    const noApproval = c.proposal ? " AND NOT EXISTS (SELECT 1 FROM approvals WHERE run_id = ?)" : "";
    const statements: D1PreparedStatement[] = [
      this.stmt(
        `UPDATE runs SET lease_token = ? WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?
           AND EXISTS (SELECT 1 FROM steps WHERE run_id = ? AND step_id = ? AND state = 'RUNNING')${noApproval}`,
        mark,
        f.runId,
        f.leaseToken,
        f.version,
        f.now,
        f.runId,
        c.stepId,
        ...(c.proposal ? [f.runId] : [])
      ),
      this.stmt(
        `UPDATE steps SET state = ?, output_json = ?, output_hash = ?, next_attempt_at = ?, last_error_code = ?,
           ended_at = CASE WHEN ? = 'COMPLETED' THEN ? ELSE ended_at END
         WHERE run_id = ? AND step_id = ? AND ${MARKER_SQL}`,
        c.stepState,
        c.output === null ? null : json(c.output),
        c.outputHash,
        c.nextAttemptAt,
        c.lastErrorCode,
        c.stepState,
        f.now,
        f.runId,
        c.stepId,
        ...mg
      ),
    ];
    for (const fin of c.traceFinish) statements.push(this.traceFinish(f.runId, fin, MARKER_SQL, mg));
    for (const t of c.traceInsert) statements.push(this.traceInsert(t, MARKER_SQL, mg));
    if (c.settlement) statements.push(...this.settlementStatements(c.settlement, f.now, MARKER_SQL, mg));
    if (c.proposal) {
      statements.push(
        this.stmt(
          `INSERT INTO approvals (id, run_id, revision, proposal_json, proposal_hash, state, decided_by, reason, created_at, decided_at)
           SELECT ?, ?, 1, ?, ?, 'PENDING', NULL, NULL, ?, NULL WHERE ${MARKER_SQL}`,
          c.proposal.approvalId,
          f.runId,
          json(c.proposal.proposal),
          c.proposal.proposalHash,
          f.now,
          ...mg
        )
      );
    }
    statements.push(
      this.stmt(
        `UPDATE runs SET state = ?, next_step_index = next_step_index + ?, output_json = COALESCE(?, output_json), resume_after = ?,
           version = version + 1, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_token = ?`,
        c.nextState,
        c.stepState === "COMPLETED" ? 1 : 0,
        c.runOutput === null ? null : json(c.runOutput),
        c.nextAttemptAt,
        f.now,
        f.runId,
        mark
      )
    );
    const results = await this.batch(statements);
    return (results[0]?.meta.changes ?? 0) === 1;
  }

  async releaseLease(runId: string, token: string): Promise<void> {
    await this.batch([
      this.stmt(
        "UPDATE runs SET lease_token = NULL, lease_expires_at = NULL, version = version + 1 WHERE id = ? AND lease_token = ?",
        runId,
        token
      ),
    ]);
  }

  async markDeadLetter(c: DeadLetterCommit): Promise<boolean> {
    const f = c.fence;
    const mark = this.marker();
    const mg = [f.runId, mark];
    const statements: D1PreparedStatement[] = [
      this.stmt(
        "UPDATE runs SET lease_token = ? WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?",
        mark,
        f.runId,
        f.leaseToken,
        f.version,
        f.now
      ),
      this.stmt(
        `UPDATE steps SET state = 'DEAD_LETTER', last_error_code = ?, ended_at = ?, next_attempt_at = NULL
         WHERE run_id = ? AND step_id = ? AND ${MARKER_SQL}`,
        c.code,
        f.now,
        f.runId,
        c.stepId,
        ...mg
      ),
    ];
    for (const fin of c.traceFinish) statements.push(this.traceFinish(f.runId, fin, MARKER_SQL, mg));
    for (const t of c.traceInsert) statements.push(this.traceInsert(t, MARKER_SQL, mg));
    if (c.settlement) statements.push(...this.settlementStatements(c.settlement, f.now, MARKER_SQL, mg));
    statements.push(
      this.stmt(
        `UPDATE runs SET state = 'DEAD_LETTER', dead_letter_code = ?, dead_letter_reason = ?, resume_after = NULL,
           version = version + 1, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_token = ?`,
        c.code,
        c.reason,
        f.now,
        f.runId,
        mark
      )
    );
    const results = await this.batch(statements);
    return (results[0]?.meta.changes ?? 0) === 1;
  }

  async reopenDeadLetter(runId: string, expectedVersion: number, _actor: Actor, now: number, trace: TraceEvent): Promise<boolean> {
    const guard = "EXISTS (SELECT 1 FROM runs WHERE id = ? AND state = 'DEAD_LETTER' AND version = ?)";
    const results = await this.batch([
      this.stmt(
        `UPDATE steps SET state = 'PENDING', started_at = ?, ended_at = NULL, next_attempt_at = NULL
         WHERE run_id = ? AND state = 'DEAD_LETTER'
           AND ordinal = (SELECT next_step_index FROM runs WHERE id = ? AND state = 'DEAD_LETTER' AND version = ?)`,
        now,
        runId,
        runId,
        expectedVersion
      ),
      this.traceInsert(trace, guard, [runId, expectedVersion]),
      this.stmt(
        `UPDATE runs SET state = 'RUNNING', dead_letter_code = NULL, dead_letter_reason = NULL, resume_after = NULL,
           version = version + 1, updated_at = ?
         WHERE id = ? AND state = 'DEAD_LETTER' AND version = ?`,
        now,
        runId,
        expectedVersion
      ),
    ]);
    return (results[2]?.meta.changes ?? 0) === 1;
  }

  async getTraces(runId: string): Promise<TraceEvent[]> {
    return (await this.all("SELECT * FROM traces WHERE run_id = ? ORDER BY started_at, id", runId)).map(toTrace);
  }

  // -------------------------------------------------------------------------
  // Approvals and simulated downstream
  // -------------------------------------------------------------------------

  async getApproval(id: string): Promise<ApprovalRecord | null> {
    const r = await this.first("SELECT * FROM approvals WHERE id = ?", id);
    return r ? toApproval(r) : null;
  }

  async getApprovalForRun(runId: string): Promise<ApprovalRecord | null> {
    const r = await this.first("SELECT * FROM approvals WHERE run_id = ?", runId);
    return r ? toApproval(r) : null;
  }

  async listPendingApprovals(limit: number): Promise<ApprovalRecord[]> {
    return (await this.all("SELECT * FROM approvals WHERE state = 'PENDING' ORDER BY created_at, id LIMIT ?", limit)).map(toApproval);
  }

  async decideApproval(c: DecisionCommit): Promise<boolean> {
    const newState = c.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    const runState = c.decision === "APPROVE" ? "RUNNING" : "REJECTED";
    const applied = "EXISTS (SELECT 1 FROM approvals WHERE id = ? AND state = ? AND revision = ? AND decided_at = ? AND decided_by = ?)";
    const appliedBinds: Bindable[] = [c.approvalId, newState, c.expectedRevision + 1, c.now, c.decidedBy];
    let results: D1Result[];
    try {
      results = await this.db.batch([
        this.stmt(
          `UPDATE approvals SET state = ?, revision = revision + 1, decided_by = ?, reason = ?, decided_at = ?
           WHERE id = ? AND state = 'PENDING' AND revision = ? AND proposal_hash = ?
             AND EXISTS (SELECT 1 FROM runs WHERE runs.id = approvals.run_id AND runs.state = 'WAITING_APPROVAL')`,
          newState,
          c.decidedBy,
          c.reason,
          c.now,
          c.approvalId,
          c.expectedRevision,
          c.expectedProposalHash
        ),
        this.stmt(
          `UPDATE runs SET state = ?, version = version + 1, updated_at = ?
           WHERE id = (SELECT run_id FROM approvals WHERE id = ?) AND state = 'WAITING_APPROVAL' AND ${applied}`,
          runState,
          c.now,
          c.approvalId,
          ...appliedBinds
        ),
        this.traceInsert(c.trace, applied, appliedBinds),
      ]);
    } catch (error) {
      if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) {
        throw new KernelError("FOREIGN_KEY", "Decider session is missing.", 500);
      }
      return storageError(error);
    }
    return (results[0]?.meta.changes ?? 0) === 1;
  }

  async commitSimulation(c: SimulationCommit): Promise<"WRITTEN" | "ALREADY_WRITTEN" | "NOT_APPROVED" | "FENCED"> {
    if (await this.getSimulatedRecord(c.fence.runId)) return "ALREADY_WRITTEN";
    const f = c.fence;
    const mark = this.marker();
    const mg = [f.runId, mark];
    const statements: D1PreparedStatement[] = [
      this.stmt(
        `UPDATE runs SET lease_token = ? WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?
           AND EXISTS (SELECT 1 FROM steps WHERE run_id = ? AND step_id = ? AND state = 'RUNNING')
           AND EXISTS (SELECT 1 FROM approvals WHERE run_id = ? AND state = 'APPROVED' AND proposal_hash = ?)
           AND NOT EXISTS (SELECT 1 FROM simulated_records WHERE run_id = ?)`,
        mark,
        f.runId,
        f.leaseToken,
        f.version,
        f.now,
        f.runId,
        c.stepId,
        f.runId,
        c.expectedProposalHash,
        f.runId
      ),
      this.stmt(
        `INSERT INTO simulated_records (id, run_id, approval_id, synthetic, target, payload_json, created_at)
         SELECT ?, run_id, id, 1, 'demo-system', ?, ? FROM approvals
         WHERE run_id = ? AND state = 'APPROVED' AND proposal_hash = ? AND ${MARKER_SQL}`,
        c.recordId,
        json(c.payload),
        f.now,
        f.runId,
        c.expectedProposalHash,
        ...mg
      ),
      this.stmt(
        `UPDATE steps SET state = 'COMPLETED', output_json = ?, output_hash = ?, ended_at = ?
         WHERE run_id = ? AND step_id = ? AND ${MARKER_SQL}`,
        json(c.output),
        c.outputHash,
        f.now,
        f.runId,
        c.stepId,
        ...mg
      ),
    ];
    for (const t of c.traceInsert) statements.push(this.traceInsert(t, MARKER_SQL, mg));
    statements.push(
      this.stmt(
        `UPDATE runs SET state = 'SUCCEEDED', next_step_index = next_step_index + 1, resume_after = NULL, version = version + 1,
           lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_token = ?`,
        f.now,
        f.runId,
        mark
      )
    );
    const results = await this.batch(statements);
    if ((results[0]?.meta.changes ?? 0) === 1) return "WRITTEN";
    if (await this.getSimulatedRecord(f.runId)) return "ALREADY_WRITTEN";
    const fenced = await this.first(
      "SELECT 1 AS ok FROM runs WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?",
      ...fenceBinds(f)
    );
    if (!fenced) return "FENCED";
    const approved = await this.first(
      "SELECT 1 AS ok FROM approvals WHERE run_id = ? AND state = 'APPROVED' AND proposal_hash = ?",
      f.runId,
      c.expectedProposalHash
    );
    return approved ? "FENCED" : "NOT_APPROVED";
  }

  async getSimulatedRecord(runId: string): Promise<SimulatedRecord | null> {
    const r = await this.first("SELECT * FROM simulated_records WHERE run_id = ?", runId);
    return r ? toSimulated(r) : null;
  }

  async listSimulatedRecords(): Promise<SimulatedRecord[]> {
    return (await this.all("SELECT * FROM simulated_records ORDER BY id")).map(toSimulated);
  }

  // -------------------------------------------------------------------------
  // Budget ledger and rate limits
  // -------------------------------------------------------------------------

  async reserveAttempt(row: ReservationRow): Promise<ReservationOutcome> {
    const fb = fenceBinds(row.fence);
    const noIncident = "NOT EXISTS (SELECT 1 FROM provider_attempts WHERE scope = ? AND utc_day = ? AND status = 'OVER_BOUND')";
    const attemptCols =
      "id, run_id, step_id, attempt, scope, utc_day, provider, model, status, reserved_micros, settled_micros, pricing_version, provider_request_id, created_at, settled_at";
    const attemptVals: Bindable[] = [
      row.attemptId,
      row.runId,
      row.stepId,
      row.attempt,
      row.scope,
      row.utcDay,
      row.provider,
      row.model,
      row.charge ? row.reservedMicros : 0,
      row.pricingVersion,
      row.now,
    ];
    const attemptSelect = "?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, NULL, ?, NULL, ?, NULL";
    const inserted = "EXISTS (SELECT 1 FROM provider_attempts WHERE id = ?)";
    const statements: D1PreparedStatement[] = [];
    if (row.charge) {
      statements.push(
        this.stmt(
          `INSERT INTO caps (scope, utc_day, request_limit, dollar_limit_micros, requests_used, reserved_micros, settled_micros, version)
           SELECT ?, ?, ?, ?, 0, 0, 0, 1 WHERE ${FENCE_SQL} AND ${noIncident}
           ON CONFLICT (scope, utc_day) DO NOTHING`,
          row.scope,
          row.utcDay,
          row.requestLimit,
          row.dollarLimitMicros,
          ...fb,
          row.scope,
          row.utcDay
        ),
        this.stmt(
          `INSERT INTO provider_attempts (${attemptCols})
           SELECT ${attemptSelect} FROM caps
           WHERE scope = ? AND utc_day = ? AND requests_used + 1 <= request_limit
             AND settled_micros + reserved_micros + ? <= dollar_limit_micros
             AND ${FENCE_SQL} AND ${noIncident}
           ON CONFLICT DO NOTHING`,
          ...attemptVals,
          row.scope,
          row.utcDay,
          row.reservedMicros,
          ...fb,
          row.scope,
          row.utcDay
        ),
        this.stmt(
          `UPDATE caps SET requests_used = requests_used + 1, reserved_micros = reserved_micros + ?, version = version + 1
           WHERE scope = ? AND utc_day = ? AND ${inserted}`,
          row.reservedMicros,
          row.scope,
          row.utcDay,
          row.attemptId
        )
      );
    } else {
      statements.push(
        this.stmt(
          `INSERT INTO provider_attempts (${attemptCols}) SELECT ${attemptSelect} WHERE ${FENCE_SQL} ON CONFLICT DO NOTHING`,
          ...attemptVals,
          ...fb
        )
      );
    }
    statements.push(this.traceInsert(row.openTrace, inserted, [row.attemptId]));
    const results = await this.batch(statements);
    const insertResult = row.charge ? results[1] : results[0];
    if ((insertResult?.meta.changes ?? 0) === 1) return "ADMITTED";
    // Classify the refusal for the caller; nothing was written.
    const fenced = await this.first(
      "SELECT 1 AS ok FROM runs WHERE id = ? AND lease_token = ? AND version = ? AND lease_expires_at > ?",
      ...fb
    );
    if (!fenced) return "FENCED";
    const dup = await this.first(
      "SELECT 1 AS ok FROM provider_attempts WHERE run_id = ? AND step_id = ? AND attempt = ?",
      row.runId,
      row.stepId,
      row.attempt
    );
    if (dup) return "FENCED";
    const incident = await this.first(
      "SELECT 1 AS ok FROM provider_attempts WHERE scope = ? AND utc_day = ? AND status = 'OVER_BOUND'",
      row.scope,
      row.utcDay
    );
    if (incident) return "INCIDENT";
    const cap = await this.getCap(row.scope, row.utcDay);
    if (cap && cap.requestsUsed + 1 > cap.requestLimit) return "REQUEST_CAP";
    return "DOLLAR_CAP";
  }

  async settleAttempt(settlement: AttemptSettlement, now: number): Promise<boolean> {
    const statements = this.settlementStatements(settlement, now, "1 = 1", []);
    const results = await this.batch(statements);
    return (results[results.length - 1]?.meta.changes ?? 0) === 1;
  }

  async getAttempts(runId: string, stepId: string): Promise<ProviderAttemptRecord[]> {
    return (await this.all("SELECT * FROM provider_attempts WHERE run_id = ? AND step_id = ? ORDER BY attempt", runId, stepId)).map(
      toAttempt
    );
  }

  async getAttempt(id: string): Promise<ProviderAttemptRecord | null> {
    const r = await this.first("SELECT * FROM provider_attempts WHERE id = ?", id);
    return r ? toAttempt(r) : null;
  }

  async getCap(scope: string, utcDay: string): Promise<CapRecord | null> {
    const r = await this.first("SELECT * FROM caps WHERE scope = ? AND utc_day = ?", scope, utcDay);
    return r ? toCap(r) : null;
  }

  async consumeRateLimit(keyHash: string, windowStart: number, limit: number, expiresAt: number): Promise<RateResult> {
    const results = await this.batch([
      this.stmt(
        `INSERT INTO rate_buckets (key_hash, window_start, count, expires_at) SELECT ?, ?, 1, ? WHERE ? >= 1
         ON CONFLICT (key_hash, window_start) DO UPDATE SET count = rate_buckets.count + 1 WHERE rate_buckets.count < ?`,
        keyHash,
        windowStart,
        expiresAt,
        limit,
        limit
      ),
      this.stmt("SELECT count FROM rate_buckets WHERE key_hash = ? AND window_start = ?", keyHash, windowStart),
    ]);
    const changed = (results[0]?.meta.changes ?? 0) === 1;
    const row = results[1]?.results[0] as Row | undefined;
    return { allowed: changed, count: row ? n(row.count) : 0 };
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async createSession(session: SessionRecord): Promise<void> {
    await this.batch([
      this.stmt(
        "INSERT INTO sessions (id, token_hash, role, csrf_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        session.id,
        session.tokenHash,
        session.role,
        session.csrfHash,
        session.createdAt,
        session.expiresAt,
        session.revokedAt
      ),
    ]);
  }

  async getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const r = await this.first("SELECT * FROM sessions WHERE token_hash = ?", tokenHash);
    return r ? toSession(r) : null;
  }

  async revokeSession(id: string, now: number): Promise<void> {
    await this.batch([this.stmt("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id)]);
  }

  async cleanupExpired(now: number, limit: number): Promise<CleanupResult> {
    const results = await this.batch(CLEANUP_SQL.map((sql) => this.stmt(sql, now, limit)));
    return {
      runs: results[5]?.meta.changes ?? 0,
      rateBuckets: results[6]?.meta.changes ?? 0,
      sessions: results[7]?.meta.changes ?? 0,
    };
  }
}
