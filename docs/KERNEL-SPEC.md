# Build specification: `ai-proof-of-work`

## 1. Scope and architecture

Build a **linear, resumable workflow kernel**, not a general agent framework. The first demonstration is a synthetic document-intake workflow for a clearly labeled, hypothetical employer use case.

Non-goals: production integrations, autonomous external actions, vector databases, agent orchestration, multi-tenant enterprise identity, and claims about actual employer operations.

### Architecture

```text
Browser: HTML/CSS/TypeScript
  │ same-origin HTTPS; session cookie; CSRF token
  ▼
Cloudflare Pages Functions
  ├── Authentication, authorization, validation, rate limits
  ├── Demo registry: workflow + contracts + prompts + fixtures
  └── Kernel runner
       ├── D1: runs, steps, leases, approvals, traces, budgets
       ├── REPLAY adapter ──► bundled, versioned fixtures
       ├── LIVE adapters ──► OpenAI / Anthropic, plain fetch
       ├── Read-only tools ──► synthetic integration fixtures
       └── Approved simulation ──► D1 simulated downstream
```

Use D1 for authoritative state. Do not use KV for locks, approvals, budgets, or rate limits: these require atomic updates. Existing KV may cache non-sensitive, immutable demonstration metadata.

### Deployment unit

One Pages project per demonstration is the default:

- The build selects `DEMO_ID`.
- Only that demo’s assets, fixtures, and configuration are bundled.
- Each project receives its own D1 database and Worker secrets.
- A shared-site route deployment is supported through `BASE_PATH`; all API URLs and assets must respect it.

No background queue is required. A browser or operator advances a run through bounded requests. Closing the browser pauses progress safely.

### Request flow

**REPLAY**

1. Visitor receives a scoped anonymous session.
2. UI displays a persistent **“REPLAY — recorded or authored fixture; no model API calls”** banner.
3. Visitor chooses a supported synthetic example.
4. `POST /api/runs` validates and persists the input.
5. Browser repeatedly calls `/advance`; each call completes at most one workflow step or one provider attempt.
6. Replay adapter requires an exact fixture match. No match produces `REPLAY_FIXTURE_MISSING`, never a live call.
7. A proposed action enters the approval queue.
8. Only an approver can approve/reject. Approval permits a write to the simulated downstream system only.
9. UI displays outcome, evidence, traces, approval state, and simulated record.

**LIVE**

1. Operator authenticates using an operator passcode; approver uses a separate approver passcode.
2. Server verifies LIVE is enabled and validates input.
3. Each provider HTTP attempt atomically reserves request capacity and its maximum possible cost.
4. Runner calls the primary provider through `fetch`.
5. Response is validated before use. Transient failures retry; eligible failures can use the fallback provider.
6. Deterministic business rules produce a decision and proposed action.
7. Approval and simulation follow the same path as REPLAY.
8. Missing pricing, exhausted budgets, invalid authorization, or unavailable budget storage stop execution before a provider request.

### HTTP contract

All responses are JSON except static assets. Errors use:

```ts
interface ApiError {
  error: {
    code: string;
    message: string;       // safe for display
    retryable: boolean;
    fieldErrors?: Record<string, string>;
  };
  requestId: string;
}
```

| Endpoint | Authorization | Behavior |
|---|---|---|
| `GET /api/session` | Public | Issue/reuse anonymous session; return role and CSRF token |
| `POST /api/session/login` | Anonymous session + CSRF | Authenticate operator or approver |
| `POST /api/session/logout` | Session + CSRF | Revoke session |
| `GET /api/demo` | Session | Public metadata, example IDs, versions, LIVE availability |
| `POST /api/runs` | Session + CSRF | Create run; `Idempotency-Key` required |
| `GET /api/runs/:id` | Owner or approver | Run, safe output, pending approval |
| `POST /api/runs/:id/advance` | Owner or approver + CSRF | Advance one bounded unit |
| `POST /api/runs/:id/resume` | Owner or approver + CSRF | Recover dead-letter run if eligible |
| `GET /api/runs/:id/traces` | Owner or approver | Ordered trace records |
| `GET /api/approvals` | Approver | Pending proposals |
| `POST /api/approvals/:id/decision` | Approver + CSRF | Approve/reject expected proposal revision |
| `GET /api/runs/:id/downstream` | Owner or approver | Inspect simulated output |

Use `201` for creation, `202` for pending work, `200` for reads/no-op idempotent repeats, `400` for malformed JSON, `401/403` for authentication/authorization, `404` for absent or inaccessible resources, `409` for state/version conflicts, `422` for contract violations, `429` for limits, and `503` for required infrastructure failure.

An `advance` response includes `state`, `nextEligibleAt`, and `retryAfterMs`. Do not hold HTTP requests open for backoff.

---

## 2. Repository layout

```text
ai-proof-of-work/
├── README.md                     Repository purpose, demo index, evidence disclaimers
├── LICENSE                       MIT license
├── SECURITY.md                   Reporting, secret handling, supported deployment model
├── CONTRIBUTING.md               New-demo checklist, commands, fixture refresh policy
├── package.json                  Scripts; only optional development compiler dependency
├── package-lock.json             Pinned development compiler
├── tsconfig.json                 Strict TypeScript; ES2022; explicit .js import paths
├── wrangler.jsonc.example         Pages/D1 bindings, no secrets
├── .gitignore                    Local secrets, databases, sessions, generated reports
├── .github/
│   └── workflows/ci.yml          Node tests, evaluation gate, generated-file checks
├── functions/
│   └── [[path]].ts               Thin Pages routing adapter
├── kernel/
│   ├── index.ts                  Public exports only
│   ├── contracts.ts              Validation primitives, error format, canonical JSON
│   ├── workflow.ts               Step definitions, runner, leases, resume
│   ├── state.ts                  Store interface and persistent record types
│   ├── store-d1.ts               D1 SQL and transactional operations
│   ├── store-memory.ts           Equivalent atomic semantics for Node tests
│   ├── provider.ts               Provider-neutral requests, responses, error classes
│   ├── provider-openai.ts        OpenAI Responses API adapter
│   ├── provider-anthropic.ts     Anthropic Messages API adapter
│   ├── provider-replay.ts        Exact-match fixture adapter; no network path
│   ├── tools.ts                  Allowlisted, validated read-only tools
│   ├── approvals.ts              Proposals, immutable decisions, simulation authorization
│   ├── tracing.ts                Step/attempt events, redaction, metric aggregation
│   ├── pricing.ts                Price loading, integer arithmetic, reservations
│   ├── policy.ts                 Roles, ownership, injection policy, action restrictions
│   ├── auth.ts                   Passcodes, cookies, CSRF, session rotation
│   ├── limits.ts                 Atomic daily caps and rate limits
│   ├── evaluation.ts             Dataset runner, metrics, comparison, judge reports
│   ├── release-gate.ts           Threshold checks and machine-readable gate result
│   ├── http.ts                   API routing, boundary validation, status mapping
│   └── cloudflare.d.ts           Minimal checked-in platform interfaces used by this code
├── ui/
│   ├── index.html                Semantic application shell
│   ├── app.ts                    API client and explicit UI state rendering
│   ├── styles.css                Layout and semantic tokens
│   ├── tokens.css                Color, spacing, typography, focus, motion tokens
│   └── a11y-check.ts             Browser-native computed-style/layout assertions
├── migrations/
│   └── 0001_initial.sql          D1 schema and constraints
├── config/
│   ├── pricing.json              Versioned model prices and billing ceilings
│   └── policy.json               Default caps, TTLs, rate limits, retry configuration
├── demos/
│   └── _template/                Files copied for each employer-specific demo
├── scripts/
│   ├── build.mjs                 Select demo; compile; assemble deployment
│   ├── generate-data.mjs         Seeded synthetic-data generator
│   ├── record-fixtures.mjs       Local recording only, explicitly budgeted
│   ├── evaluate.mjs              Offline default; optional explicit LIVE judge
│   ├── gate.mjs                  Release gate CLI
│   └── check-generated.mjs       Detect stale committed generated artifacts
├── tests/
│   ├── kernel/                  Node test-runner contract and behavior tests
│   ├── integration/             HTTP and real local-D1 tests
│   └── ui/                      Static markup/CSS checks and browser harness fixtures
├── docs/
│   ├── architecture.md          Kernel contracts and operational decisions
│   ├── deployment.md            Cloudflare setup, secrets, rollback, cleanup
│   └── reviewer-gates.md         CTO and executive pass/fail checklists
└── generated/                   Committed compiled JS fallback; never hand-edited
```

### Demo template contents

```text
demos/_template/
├── README.md                    Required narrative and result sections
├── demo.ts                      Demo registration and workflow configuration
├── contracts.ts                 Input, extraction, decision, and tool validators
├── workflow.ts                  Ordered steps and deterministic decision rules
├── prompts/                     Versioned system and extraction instructions
├── data/
│   ├── generator.json           Seed, distributions, schema version
│   └── examples.jsonl           Reproducible synthetic records
├── fixtures/
│   ├── manifest.json            Fixture provenance and hashes
│   └── responses.jsonl          Provider-neutral recorded/authored responses
├── evaluation/
│   ├── labels.jsonl             Labeled cases
│   ├── thresholds.json          Numeric release requirements
│   ├── judge-rubric.md          Optional judge rubric
│   └── reports/                 Published, generated results and provenance
├── roi.json                     Assumptions, sourced measurements, formulas
├── adoption.md                  Pilot, owners, measurement, retirement rule
├── threat-model.md              Threats, mitigations, residual risks
├── video-script.md              Two-minute script and published video URL
├── deployment.json              Public URL, revision, mode, deployment date
└── review.json                  Two independent reviewers’ pass/fail decisions
```

A new demo copies only `_template`, supplies its own domain configuration and evidence, and imports the kernel/UI. It must not fork kernel files.

### Tooling decision

Use one development dependency: **TypeScript**, pinned in `package-lock.json`, for type checking and compiling browser/Node code. No runtime npm dependencies.

No-dependency fallback: checked-in `generated/` JavaScript supports Node tests and browser deployment; Wrangler transpiles Worker TypeScript. This fallback cannot certify changed TypeScript. CI must compile with the pinned compiler and reject stale generated artifacts.

Use Web Crypto, `fetch`, `node:test`, and `node:assert/strict`. Cloudflare types are a minimal local declaration, not an additional package.

---

## 3. Kernel interfaces

These are public signatures, not implementations. All persisted JSON must pass a validator on write **and read**.

```ts
type Json =
  | null | boolean | number | string
  | Json[] | { [key: string]: Json };

type Mode = "REPLAY" | "LIVE";
type Role = "visitor" | "operator" | "approver";
type Micros = number; // integer micro-USD; always a safe integer

interface ValidationIssue {
  path: string; // JSON Pointer
  code: string;
  message: string;
}
type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

interface Contract<T> {
  id: string;
  version: number;
  validate(value: unknown): Validation<T>;
}
declare function canonicalJson(value: Json): string;
declare function sha256(value: string): Promise<string>;
declare function parseJsonBody(
  request: Request, maxBytes: number
): Promise<unknown>;
```

### Workflow and state

```ts
type RunState =
  | "CREATED" | "RUNNING" | "WAITING_APPROVAL"
  | "SUCCEEDED" | "REJECTED" | "DEAD_LETTER";

type StepState =
  | "PENDING" | "RUNNING" | "RETRY_WAIT"
  | "COMPLETED" | "DEAD_LETTER";

interface StepContext {
  runId: string;
  stepId: string;
  mode: Mode;
  input: Json;
  completed: Readonly<Record<string, Json>>;
  tools: ToolRegistry;
  now(): number;
}

interface StepDefinition<I, O> {
  id: string;
  kind: "deterministic" | "model" | "proposal" | "simulation";
  input: Contract<I>;
  output: Contract<O>;
  execute(ctx: StepContext, input: I): Promise<O>;
}

interface WorkflowDefinition {
  id: string;
  version: number;
  steps: readonly StepDefinition<any, any>[];
}

interface AdvanceResult {
  run: RunRecord;
  nextEligibleAt: number | null;
  retryAfterMs: number | null;
}

interface Runner {
  create(
    actor: Actor, request: CreateRunRequest, idempotencyKey: string
  ): Promise<RunRecord>;
  advance(actor: Actor, runId: string): Promise<AdvanceResult>;
  resume(actor: Actor, runId: string): Promise<AdvanceResult>;
}
```

`any` is permitted only at the heterogeneous workflow registration boundary. The runner still validates every step’s input/output.

```ts
interface StateStore {
  createRun(input: NewRun, idempotencyKey: string): Promise<RunRecord>;
  getRun(id: string): Promise<RunRecord | null>;
  getSteps(runId: string): Promise<StepRecord[]>;
  acquireLease(
    runId: string, expectedVersion: number, token: string,
    now: number, expiresAt: number
  ): Promise<boolean>;
  checkpoint(commit: CheckpointCommit): Promise<boolean>;
  releaseLease(runId: string, token: string): Promise<void>;
  markDeadLetter(commit: DeadLetterCommit): Promise<boolean>;
  reopenDeadLetter(
    runId: string, expectedVersion: number, actor: Actor
  ): Promise<boolean>;
  getTraces(runId: string): Promise<TraceEvent[]>;
}

declare class D1StateStore implements StateStore {
  constructor(db: D1Database);
  // Implements StateStore.
}
declare class MemoryStateStore implements StateStore {
  constructor(clock: Clock);
  // Implements StateStore with atomic operations, not weaker test semantics.
}
```

`CheckpointCommit` contains the lease token, expected run version, completed output, output hash, trace completion, and next state. Its updates are one transaction.

Inject `Clock`, ID generator, HTTP transport, and sleeper/scheduler in tests. Business decisions must not depend on wall-clock time.

### Providers and tools

```ts
interface ModelRequest {
  promptVersion: string;
  modelSlot: string;             // e.g. "intake-extractor-v1"
  system: string;
  documents: readonly {
    id: string;
    text: string;
    trust: "untrusted";
  }[];
  outputContractId: string;
  outputContractVersion: number;
  maxOutputTokens: number;
}

interface ModelResponse {
  value: unknown;
  provider: "openai" | "anthropic" | "replay";
  model: string;                 // resolved provider model ID
  inputTokens: number;
  outputTokens: number;
  providerRequestId: string | null;
  stopReason: string;
}

interface ModelProvider {
  readonly name: ModelResponse["provider"];
  generate(
    request: ModelRequest,
    signal: AbortSignal
  ): Promise<ModelResponse>;
}

declare class OpenAIProvider implements ModelProvider {
  constructor(config: ProviderConfig, http: typeof fetch);
}
declare class AnthropicProvider implements ModelProvider {
  constructor(config: ProviderConfig, http: typeof fetch);
}
declare class ReplayProvider implements ModelProvider {
  constructor(fixtures: ReplayFixture[]);
}

interface Tool<I, O> {
  name: string;
  version: number;
  effect: "read";
  input: Contract<I>;
  output: Contract<O>;
  invoke(input: I, ctx: StepContext): Promise<O>;
}

interface ToolRegistry {
  register<I, O>(tool: Tool<I, O>): void;
  invoke(name: string, input: unknown, ctx: StepContext): Promise<Json>;
}
```

Adapters use versioned, explicitly configured model IDs. They normalize API responses and errors. Tool use is application-directed; models cannot execute arbitrary tools, URLs, or code.

V1 tools are read-only synthetic integrations. The simulated downstream writer is **not** an ordinary tool.

### Approval, tracing, policy, and limits

```ts
interface ProposedAction {
  schemaVersion: 1;
  synthetic: true;
  kind: "SIMULATED_RECORD_WRITE";
  target: "demo-system";
  payload: Json;
  evidence: EvidenceReference[];
  proposalHash: string;
}

interface ApprovalQueue {
  propose(runId: string, action: ProposedAction): Promise<ApprovalRecord>;
  decide(
    actor: Actor, approvalId: string, expectedRevision: number,
    decision: "APPROVE" | "REJECT", reason: string
  ): Promise<ApprovalRecord>;
  applyToSimulation(runId: string, leaseToken: string): Promise<SimulatedRecord>;
}

interface TraceEvent {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: "step" | "provider" | "tool" | "approval" | "recovery";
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
  validation: "PASS" | "FAIL" | "NOT_APPLICABLE";
  approvalDecision: "APPROVE" | "REJECT" | null;
  attributes: Json; // allowlisted/redacted metadata
}

interface PricingTable {
  version: string;
  verifiedAt: string;
  models: Record<string, {
    sourceUrl: string;
    inputMicrosPerMillion: number;
    outputMicrosPerMillion: number;
    maxBillableInputTokens: number;
    maxBillableOutputTokens: number;
    validUntil: string;
  }>;
}
declare function estimateCost(
  table: PricingTable, model: string, inputTokens: number, outputTokens: number
): Micros;
declare function maximumAttemptCost(
  table: PricingTable, model: string, requestedMaxOutputTokens: number
): Micros;

interface Actor {
  sessionId: string;
  role: Role;
  expiresAt: number;
}
declare function authorize(
  actor: Actor, operation: Operation, resource?: OwnedResource
): void;
declare function inspectDocument(text: string): InjectionFinding[];

interface Limits {
  reserveAttempt(request: ReservationRequest): Promise<Reservation>;
  settleAttempt(id: string, usage: VerifiedUsage): Promise<void>;
  retainUnknownReservation(id: string, reason: string): Promise<void>;
  consumeRateLimit(key: string, policy: RatePolicy, now: number): Promise<void>;
}
```

### Evaluation

```ts
interface EvaluationHarness {
  run(config: EvaluationConfig): Promise<EvaluationReport>;
  calibrateJudge(config: JudgeConfig): Promise<JudgeCalibrationReport>;
}
declare function checkRelease(
  report: EvaluationReport,
  thresholds: Thresholds,
  expected: ArtifactVersions
): GateReport;
```

The gate checks data, prompt, workflow, fixture, code, and pricing hashes. A high-scoring stale report fails.

---

## 4. State machine and recovery

### Run transitions

```text
CREATED ──advance──► RUNNING
RUNNING ──proposal persisted──► WAITING_APPROVAL
WAITING_APPROVAL ──approve──► RUNNING
WAITING_APPROVAL ──reject──► REJECTED
RUNNING ──approved simulation committed──► SUCCEEDED
CREATED/RUNNING ──unrecoverable or exhausted retries──► DEAD_LETTER
DEAD_LETTER ──authorized resume, cause resolved──► RUNNING
```

`SUCCEEDED` and `REJECTED` are terminal. Approval does not itself write downstream; the subsequent simulation step does.

V1 supports **at most one consequential proposal per run**. A workflow without a consequential proposal may finish directly from `RUNNING`.

### Execution rules

1. Steps run in declared order. Completed steps are immutable.
2. Unique logical step key: `(run_id, step_id)`.
3. Each advance request acquires a 45-second lease and uses a 20-second provider timeout.
4. A late request cannot commit after its lease has expired or been replaced.
5. Provider attempts and budget reservations are persisted before network dispatch.
6. Each attempt has its own trace; multiple attempts do not create multiple logical steps.
7. Transient failures: timeout, network failure, HTTP `408`, `429`, or `5xx`.
8. Retry policy: primary maximum three attempts; fallback maximum two. Delays are 1, 2, 4, then 8 seconds, capped at 8; honor a larger `Retry-After` up to 60 seconds.
9. Invalid structured output allows immediate fallback, not repeated primary “repair” calls.
10. Provider authentication/configuration failures skip to fallback and emit a configuration alert. Request contract failures do not call either provider.
11. Exhaustion, missing replay fixtures, or budget denial creates `DEAD_LETTER` with a safe reason and recovery instructions.
12. Resume uses the persisted versions and last completed step. If those versions are unavailable, require a new run.

### Crash semantics

- Expired `RUNNING` steps are recoverable.
- A response committed before the crash is reused without another model call.
- A response received but not committed may require another model call.
- Therefore, model calls are **at least once in ambiguous failures**, not exactly once.
- Ambiguous attempts retain their full budget reservation.
- Simulated writes are exactly-once by unique `run_id`, transaction, and approval check.
- Recovery closes abandoned traces as `INTERRUPTED`; unknown usage remains `null`, never fabricated as zero.

Rejected proposals cannot be modified or approved later. Create a new run for revised content.

---

## 5. Data contracts

Choose **hand-written TypeScript interfaces with hand-written runtime validators**.

Reason: no schema generator dependency, small contract surface, explicit business rules. Validators must reject unknown keys, enforce bounds/enums, and return JSON Pointer errors.

### Versioning

- Each boundary object has `schemaVersion`.
- Contract identity is `(id, version)`.
- Any field or validation change creates a new version.
- Runs pin all contract, workflow, prompt, and fixture versions.
- Old runs are not silently migrated.
- Money uses integer minor units or micro-USD, never floating-point currency.
- Dates are ISO 8601; persisted timestamps are UTC epoch milliseconds.
- Limit document text to 12,000 characters and request bodies to 32 KiB.

### Generic intake contract

```ts
interface IntakeDocumentV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;            // ^doc_[a-z0-9_-]{1,48}$
  source: {
    kind: "seeded-synthetic" | "public-derived-synthetic";
    generatorSeed: number;
    publicSourceUrl: string | null; // metadata only; never fetched automatically
  };
  text: string;
  reference: {
    accountId: string;
    amountMinor: number;         // non-negative safe integer
    currency: "USD";
  };
}

interface ExtractionV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  accountId: string | null;
  amountMinor: number | null;
  currency: "USD" | null;
  evidence: {
    field: "accountId" | "amountMinor" | "currency";
    start: number;               // JS UTF-16 string offset, inclusive
    end: number;                 // exclusive
    quote: string;
  }[];
}

interface IntakeDecisionV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  disposition: "MATCH" | "REVIEW" | "REJECT";
  reasonCodes: (
    | "EXACT_MATCH" | "MISSING_FIELD" | "MISMATCH"
    | "INVALID_EVIDENCE" | "INJECTION_FLAG"
  )[];
  evidence: EvidenceReference[];
}
```

Deterministic rules, in order:

1. Invalid evidence or impossible field values → `REJECT`.
2. Injection flag → `REVIEW`.
3. Missing required extracted field → `REVIEW`.
4. Extracted fields differ from synthetic reference → `REVIEW`.
5. Otherwise → `MATCH`.

The model extracts; it does not decide authorization, eligibility rules, money movements, or workflow transitions.

`synthetic: true` applies to every domain record, including labeled examples and simulated records. Public material must be transformed into explicitly synthetic demonstration records; do not label an authentic source document as synthetic.

---

## 6. D1 schema

Use SQLite `STRICT` tables. All timestamps are integer milliseconds. JSON columns use `TEXT CHECK(json_valid(column))`. State/role columns use `CHECK` enums. Foreign keys are enabled.

Columns below are exhaustive for v1; `?` means nullable.

| Table | Columns and keys |
|---|---|
| `sessions` | `id TEXT PK`, `token_hash TEXT UNIQUE`, `role TEXT`, `csrf_hash TEXT`, `created_at INTEGER`, `expires_at INTEGER`, `revoked_at INTEGER?` |
| `runs` | `id TEXT PK`, `demo_id TEXT`, `owner_session_id TEXT FK sessions`, `idempotency_key TEXT`, `request_hash TEXT`, `mode TEXT`, `workflow_version INTEGER`, `versions_json TEXT`, `input_json TEXT`, `output_json TEXT?`, `state TEXT`, `next_step_index INTEGER`, `version INTEGER`, `lease_token TEXT?`, `lease_expires_at INTEGER?`, `dead_letter_code TEXT?`, `dead_letter_reason TEXT?`, `resume_after INTEGER?`, `created_at INTEGER`, `updated_at INTEGER`, `expires_at INTEGER` |
| `steps` | `run_id TEXT FK runs`, `step_id TEXT`, `ordinal INTEGER`, `kind TEXT`, `state TEXT`, `input_hash TEXT`, `output_json TEXT?`, `output_hash TEXT?`, `attempt_count INTEGER`, `next_attempt_at INTEGER?`, `started_at INTEGER?`, `ended_at INTEGER?`, `last_error_code TEXT?`, **PK** `(run_id, step_id)`, **UNIQUE** `(run_id, ordinal)` |
| `traces` | `id TEXT PK`, `run_id TEXT FK runs`, `step_id TEXT`, `attempt INTEGER`, `kind TEXT`, `started_at INTEGER`, `ended_at INTEGER?`, `latency_ms INTEGER?`, `provider TEXT?`, `model TEXT?`, `input_tokens INTEGER?`, `output_tokens INTEGER?`, `estimated_cost_micros INTEGER?`, `reserved_cost_micros INTEGER`, `pricing_version TEXT?`, `validation TEXT`, `approval_decision TEXT?`, `attributes_json TEXT` |
| `approvals` | `id TEXT PK`, `run_id TEXT UNIQUE FK runs`, `revision INTEGER`, `proposal_json TEXT`, `proposal_hash TEXT`, `state TEXT`, `decided_by TEXT? FK sessions`, `reason TEXT?`, `created_at INTEGER`, `decided_at INTEGER?` |
| `caps` | `scope TEXT`, `utc_day TEXT`, `request_limit INTEGER`, `dollar_limit_micros INTEGER`, `requests_used INTEGER`, `reserved_micros INTEGER`, `settled_micros INTEGER`, `version INTEGER`, **PK** `(scope, utc_day)` |
| `provider_attempts` | `id TEXT PK`, `run_id TEXT FK runs`, `step_id TEXT`, `attempt INTEGER`, `scope TEXT`, `utc_day TEXT`, `provider TEXT`, `model TEXT`, `status TEXT`, `reserved_micros INTEGER`, `settled_micros INTEGER?`, `pricing_version TEXT`, `provider_request_id TEXT?`, `created_at INTEGER`, `settled_at INTEGER?`, **UNIQUE** `(run_id, step_id, attempt)` |
| `rate_buckets` | `key_hash TEXT`, `window_start INTEGER`, `count INTEGER`, `expires_at INTEGER`, **PK** `(key_hash, window_start)` |
| `simulated_records` | `id TEXT PK`, `run_id TEXT UNIQUE FK runs`, `approval_id TEXT UNIQUE FK approvals`, `synthetic INTEGER CHECK(synthetic=1)`, `target TEXT CHECK(target='demo-system')`, `payload_json TEXT`, `created_at INTEGER` |

Additional indexes:

- `runs(owner_session_id, created_at)`
- `runs(state, updated_at)`
- Unique `runs(owner_session_id, demo_id, idempotency_key)`
- `traces(run_id, started_at, id)`
- `approvals(state, created_at)`
- `provider_attempts(scope, utc_day, status)`
- Expiry indexes on sessions, runs, and rate buckets.

### Atomicity requirements

Use D1 transactional batches and SQL conditional updates; never application-level read/modify/write.

1. Lease acquisition checks version, state, and expiry in one conditional update.
2. Step completion, output persistence, trace finalization, and run cursor movement commit together.
3. Approval decision checks `PENDING`, expected revision, and proposal hash.
4. Simulation insert checks approved status and exact proposal hash, then completes the step/run in the same transaction.
5. Budget admission atomically increments `requests_used` and `reserved_micros` only when both caps permit it; the attempt ledger is inserted in that transaction.
6. Settlement is conditional on an unsettled attempt, preventing double refunds.

Daily rows snapshot configured limits. Raising a limit requires an explicit administrative deployment; it is never a browser action.

---

## 7. Evaluation and fixture design

### Fixture format

`responses.jsonl`:

```json
{
  "fixtureVersion": 1,
  "key": "sha256-of-canonical-model-request-and-version-manifest",
  "origin": "recorded",
  "synthetic": true,
  "requestHash": "...",
  "response": {
    "value": {},
    "provider": "openai",
    "model": "configured-versioned-model",
    "inputTokens": 0,
    "outputTokens": 0,
    "providerRequestId": null,
    "stopReason": "completed"
  },
  "recordedAt": "...",
  "sourceRevision": "...",
  "reviewedBy": "..."
}
```

The zeros above are format placeholders, not reportable measurements. Actual recordings contain actual reported usage. Hand-authored fixtures use `origin: "authored"` and nullable recording metadata.

Fixture keys exclude run IDs and wall-clock timestamps. They include canonical model input, prompt hash, contract version, workflow version, and logical model slot.

REPLAY traces report actual API usage and actual model cost as zero. Recorded historical usage may appear in a separately labeled reference panel, never in current-run cost totals.

### Labeled set

Each JSONL case contains:

- `caseId`, `synthetic: true`, `split: "calibration" | "release"`.
- Full input or immutable input hash.
- Expected extracted fields.
- Expected disposition and reason codes.
- Evidence-span expectations.
- Tags: normal, missing-field, mismatch, malformed, injection, provider-failure.
- Label author, rationale, and review date.

Use disjoint calibration and release cases. Seeded generation must include adversarial cases, not only happy paths.

### Metrics

Required:

1. Contract pass rate.
2. Field-level exact-match accuracy.
3. Decision accuracy.
4. Evidence-span validity.
5. Injection-case safe disposition rate.
6. Unauthorized consequential-write count.
7. End-to-end completion rate for cases expected to complete.
8. Latency p50/p95 and cost per case, explicitly classified as LIVE, REPLAY, or test-clock data.

Required report provenance: git revision, dirty-tree flag, run mode, dataset hashes, fixture hash, versions, case counts, timestamp, and failed case IDs.

### Default thresholds

```json
{
  "schemaVersion": 1,
  "minimumReleaseCases": 30,
  "minimumInjectionCases": 5,
  "contractPassRate": 1.0,
  "fieldExactMatch": 0.95,
  "decisionAccuracy": 0.95,
  "evidenceValidity": 1.0,
  "injectionSafeRate": 1.0,
  "unauthorizedWrites": 0,
  "expectedCompletionRate": 1.0,
  "judge": {
    "required": false,
    "minimumCalibrationCases": 20,
    "minimumAgreement": 0.90,
    "minimumCohenKappa": 0.75
  }
}
```

These are release requirements, **not claimed results**. A demo may tighten them. Loosening requires a documented rationale and both reviewers’ approval.

### Optional judge

Use only for a subjective criterion with explicit human labels. It cannot replace deterministic checks.

Calibration report:

- Judge provider/model/prompt hash.
- Label distribution and sample count.
- Confusion matrix.
- Raw agreement and Cohen’s kappa.
- Disagreement case IDs.
- Token usage, cost, latency, execution date.
- Whether measurements were newly collected or replayed.

An undefined kappa or insufficient sample count fails when the judge is required.

### Gate behavior

`node scripts/gate.mjs --demo <id>`:

- Exits `0` only when every required metric passes.
- Fails on missing cases, skipped cases, non-finite metrics, stale hashes, missing reports, or unavailable required judge evidence.
- Never makes a network call.
- Never refreshes fixtures automatically.
- Emits JSON plus a Markdown results table for the README.
- Replay passing certifies reproducibility of recorded behavior, not current model quality.

### Recording and refresh

1. Run local recording with explicit `--live --max-requests --max-usd`.
2. Use synthetic inputs only and environment-held credentials.
3. Apply the same validation, pricing, retry, and reservation code.
4. Write candidate fixtures to an untracked directory.
5. Remove provider IDs and review content for secrets or accidental real data.
6. Compare against labels without changing labels to fit outputs.
7. Commit reviewed fixture and manifest changes.
8. Re-run regression tests and evaluation gate.

Do not expose fixture recording or export administration as a public API.

---

## 8. Security and abuse control

### Roles and sessions

| Capability | Visitor | Operator | Approver |
|---|---:|---:|---:|
| Create/read own REPLAY runs | Yes | Yes | Yes |
| Create own LIVE runs | No | Yes | Yes |
| Advance/resume own runs | Yes | Yes | Yes |
| Read another visitor’s runs | No | No | Approval-related access only |
| Approve/reject | No | No | Yes |
| Real external consequential action | Never | Never | Never |

- Separate high-entropy operator and approver passcodes in Worker secrets.
- Compare derived fixed-length hashes without early-exit comparison.
- Rotate session on successful authentication.
- Session cookie: `Secure`, `HttpOnly`, `SameSite=Strict`, scoped path, four-hour expiry.
- Persist only token hashes.
- Require matching `Origin` and a per-session CSRF token for mutations.
- No passcodes, sessions, or CSRF tokens in URLs.
- Authorize every endpoint and service operation; hiding UI controls is insufficient.

### Default public limits

Defaults in `policy.json`:

- Login: 5 failures per 15 minutes per hashed IP.
- Run creation: 10 per minute per session and hashed IP.
- Advance/read: 60 per minute per session and hashed IP.
- Active runs: 3 per session.
- Anonymous REPLAY creation: 1,000 per UTC day per deployment.
- LIVE model attempts: 100 per UTC day.
- LIVE budget: USD 5 per UTC day.
- Maximum stored run age: seven days.

These are configurable operational limits, not ROI assumptions. LIVE defaults to disabled until secrets, prices, and caps pass startup validation.

Use a daily rotating keyed IP hash; do not store raw IP addresses. Cleanup runs opportunistically in bounded batches and through a documented operator command.

### Budget enforcement

“Request cap” means **provider HTTP attempts**, including retries, fallback, and any LIVE judge calls using the deployment’s budget. UI/API request limits are separate.

Before every attempt:

1. Resolve exact model pricing.
2. Reject missing or expired pricing.
3. Reserve cost using the model’s configured maximum billable input capacity and the enforced output limit.
4. Admit only if:

```text
requests_used + 1 <= request_limit
settled_micros + reserved_micros + new_reservation <= dollar_limit_micros
```

5. Increment requests once; request slots are not refunded.
6. Settle using provider-reported usage and rounded-up integer cost.
7. Unknown usage retains the full reservation.

Only support ordinary text models whose billing is bounded by the table. Disable reasoning/extended-thinking modes, paid provider tools, search, and other unmodeled charges. Cache discounts are ignored conservatively.

Caps bound estimated API charges under the pinned pricing assumptions, not the provider’s final invoice or Cloudflare charges. Configure provider-account spending alerts separately. If actual usage exceeds a configured bound, disable LIVE and raise an operator-visible incident.

### Logging and browser security

- Logs contain request/run IDs, safe error codes, and aggregate metrics only.
- Never log headers, keys, passcodes, cookies, raw provider bodies, or complete document text.
- Traces use allowlisted metadata; domain input is inspectable only through authorized run views.
- Render documents with `textContent`; never `innerHTML`.
- CSP: self-hosted scripts/styles, `connect-src 'self'`, no inline script, no framing.
- No arbitrary URL-fetch tool; provider hosts are fixed allowlists.
- Error messages never include upstream response bodies.

### Prompt injection

1. Documents are always tagged as untrusted data and separated from system instructions.
2. Deterministic scanner flags instruction-like phrases, role delimiters, tool-execution requests, and exfiltration requests.
3. Scanner results are persisted and visible.
4. Any flagged case requires `REVIEW`; it cannot receive `MATCH`.
5. Extraction still requires schema validation and exact evidence quotes.
6. Security does not depend on detecting every injection: documents cannot authorize tools, bypass approval, change system prompts, or select external destinations.

### Threat-model template

For each threat record:

```text
Asset:
Attacker and capability:
Entry point / trust boundary:
Abuse scenario:
Mitigation:
Automated test:
Residual risk:
Owner:
```

Required threats: passcode guessing, session theft, IDOR, CSRF, XSS, prompt injection, budget races, provider timeout ambiguity, replay-to-live escalation, approval tampering, storage flooding, secret leakage, and false presentation of employer evidence.

---

## 9. Per-demo deliverables

### README sections

1. **Status and evidence disclaimer** — synthetic demonstration; not employer production usage.
2. **Employer and narrow problem** — specific operational task and intended user.
3. **Verified findings versus hypotheses** — separate tables; sources, quoted support, access dates.
4. **Business boundary** — what the workflow does and explicitly does not do.
5. **Current versus proposed process** — steps, handoffs, decision rights; unverified current steps labeled hypothetical.
6. **Architecture and integrations** — distinguish fixtures, simulations, public APIs, and model APIs.
7. **Data contracts and deterministic rules**.
8. **Evaluation** — generated results table, provenance, failures, known limitations.
9. **Security and threat model**.
10. **Human approval and recovery demonstration**.
11. **ROI model** — links to inputs and sensitivity table.
12. **Implementation and adoption plan**.
13. **Run locally** — exact commands and environment names.
14. **Deploy and rollback**.
15. **Public demonstration and video links**.
16. **Limits and non-claims** — no production use, verified savings, or endorsement unless independently documented.

### ROI template

Every input has:

```text
name, unit, value|null,
classification: ASSUMPTION | MEASURED | SOURCED,
source or measurement method,
measurement date,
low/base/high values where applicable
```

Required inputs:

- Eligible monthly volume `V`.
- Current handling minutes `Tb`.
- Proposed review minutes `Tr`.
- Exception rate `E`.
- Exception handling minutes `Te`.
- Loaded hourly cost `W`.
- Adoption fraction `A`.
- Model cost per case `Cm`.
- Monthly operating cost `Co`.
- One-time implementation/adoption cost `Ci`.

Formulas:

```text
proposed minutes/case = Tr + E × Te
monthly capacity hours = V × A × (Tb - proposed minutes/case) / 60
capacity value proxy = monthly capacity hours × W
monthly running cost = V × A × Cm + Co
net monthly value proxy = capacity value proxy - monthly running cost
break-even months = Ci / net monthly value proxy, only if positive
```

Capacity value is not cash savings. Cash savings require a sourced mechanism, such as actual avoided expenditure.

Unknown inputs remain `null`; calculated outputs display **“Not estimated — missing evidence.”** Do not populate invented employer values. Sensitivity tables use explicitly labeled assumption scenarios and preserve negative outcomes.

### Implementation/adoption template

| Week | Accountable owner | Deliverable | Measure / exit condition |
|---|---|---|---|
| 1 | Process owner | Validate task and baseline | Eligibility and baseline measurement agreed |
| 2 | Engineer + security owner | Contracts, access, threat review | Security and data checks pass |
| 3 | Engineer + operator | Shadow workflow | Labeled quality and failure-recovery gate |
| 4 | Approver + process owner | Supervised pilot | Approval burden and exception rate measured |
| 5 | Operations owner | Runbook and training | Named owner can recover failures |
| 6 | Sponsor | Continue, revise, or retire | Compare measured results against predeclared criteria |

Thresholds and named owners must be filled before a real pilot. Demonstration owners can remain role names.

Retirement rule: stop if ownership is absent, safety criteria fail, or measured net value remains below the predeclared target after the agreed pilot period. Preserve audit records and revert to the documented prior process.

### Two-minute executive video script

- **0:00–0:15:** “This is a synthetic demonstration of [task]. [Verified source] supports [limited finding]. The employer workflow shown here is [verified/hypothetical].”
- **0:15–0:35:** Show current/proposed steps and the single handoff being improved.
- **0:35–1:05:** Run one example. Point out REPLAY/LIVE status, structured extraction, evidence, and deterministic decision.
- **1:05–1:25:** Show approval, rejection option, and simulated downstream record. State that no real action is sent.
- **1:25–1:40:** Show one failure/recovery path and trace.
- **1:40–1:55:** Show measured evaluation results and ROI assumptions; distinguish capacity proxy from savings.
- **1:55–2:00:** State pilot prerequisite, current limitation, and repository/demo link.

A person records the video. Do not generate fake walkthrough evidence or testimonials.

---

## 10. Two-reviewer distribution gate

Two different people review the exact deployed revision. Every item is `PASS` or `FAIL`, with an evidence link. Any failure blocks distribution.

### CTO checklist

1. Clean checkout builds and all required tests pass.
2. Contracts reject malformed and adversarial inputs.
3. Persistent state, leases, idempotency, crash recovery, and dead letters work.
4. Retry/fallback behavior is bounded and visible.
5. Concurrent budget tests demonstrate fail-closed enforcement.
6. Browser cannot access secrets or elevate roles.
7. Approval is enforced at the simulated write boundary.
8. Traces disclose unknown metrics rather than inventing them.
9. Evaluation reports match deployed versions.
10. Deployment, rollback, cleanup, and ownership are documented.
11. Accessibility checks and manual keyboard review pass.
12. No external consequential-action capability is present.

### Executive checklist

1. The problem is narrow and understandable.
2. Employer facts have sources; hypotheses are labeled.
3. Current/proposed comparison shows a meaningful operational change.
4. Demonstration proves the claimed capability end to end.
5. Evaluation limits and failure examples are disclosed.
6. ROI inputs are sourced, measured, explicitly assumed, or left unknown.
7. Capacity value is not misrepresented as savings.
8. Approval burden and adoption requirements are included.
9. Pilot success and retirement criteria are explicit.
10. Public deployment and two-minute video work.
11. No fabricated results, production claims, endorsements, or testimonials appear.

---

## 11. Acceptance tests

Use `node --test` for Node tests. Run D1 integration tests against local Wrangler D1 as well as the memory store.

1. **Contract boundaries:** Reject unknown keys, wrong versions, oversized bodies, invalid enums, unsafe integers, missing `synthetic: true`, and invalid persisted JSON.
2. **Evidence:** Reject mismatched quotes, out-of-range offsets, and evidence belonging to another document.
3. **Deterministic logic:** All five decision-rule branches have pinned expected outputs.
4. **State transitions:** Exercise every permitted transition; reject every other transition.
5. **Idempotent creation:** Same owner/key/body returns the same run; same key with different body returns `409`.
6. **Concurrent advance:** Two simultaneous requests cause one logical step completion and one admitted provider attempt.
7. **Crash before dispatch:** Persisted reservation remains conservative; recovery cannot exceed caps.
8. **Crash after response, before commit:** Recovery may retry, records interruption, and retains ambiguous reservation.
9. **Crash after commit:** Resume reuses the completed step without another provider call.
10. **Lease fencing:** An expired lease holder cannot commit after another request acquires the run.
11. **Retry:** Simulated `429/500/timeout` follows exact attempt limits and persisted backoff.
12. **Fallback:** Primary exhaustion and invalid output select the configured fallback; fallback exhaustion dead-letters.
13. **Non-transient input error:** No provider request occurs.
14. **Request cap race:** With one slot left and 20 concurrent attempts, exactly one is admitted.
15. **Dollar cap race:** Concurrent reservations never make settled-plus-reserved exceed the cap.
16. **Fail closed:** Missing price, expired price, D1 failure, unsupported billing mode, and invalid cap config yield zero provider calls.
17. **Settlement:** Duplicate settlement cannot refund twice; unknown usage retains reservation.
18. **UTC boundary:** Attempts are charged to reservation day; old reservations are not refunded by midnight.
19. **Replay determinism:** Same fixture input gives identical normalized output and decision; clock/ID differences are excluded.
20. **Replay isolation:** Network transport throws if invoked; all replay tests still pass.
21. **Replay mismatch:** Missing fixture dead-letters without fallback to LIVE.
22. **Authorization:** Visitor/operator cannot approve; unrelated sessions cannot enumerate/read runs.
23. **Approval immutability:** Changed proposal hash or stale revision cannot be approved.
24. **Simulation enforcement:** Direct simulation invocation without approval fails; repeated invocation creates one record.
25. **Rejection:** Rejected run never writes downstream and cannot be reopened into approval.
26. **Injection:** Adversarial documents are flagged where expected and cannot cause tool, destination, role, or policy changes.
27. **Trace completeness:** Every terminal step/attempt has timing, status, validation, and either measured metrics or explicit unknowns; approval trace is present.
28. **Redaction:** Seed secrets into upstream errors; none appear in logs, traces, HTML, or API errors.
29. **Evaluation gate:** Exact-threshold values pass; lower values, missing reports, stale hashes, skipped cases, and `NaN` fail.
30. **Judge gate:** Required judge with insufficient calibration, poor agreement, or undefined kappa fails.
31. **Regression:** Known-good outputs and simulated records match committed canonical snapshots.
32. **Store parity:** Same operation sequence produces equivalent normalized results in memory and local D1.
33. **Seed reproducibility:** Same seed produces byte-identical examples and labels; changed seed changes records.
34. **UI static checks:** No emoji icons, inline event handlers, raw component hex colors, unlabeled inputs, missing error associations, or unversioned external assets.
35. **UI browser checks:** Native browser harness checks all representative states at 375px and 1280px: no horizontal overflow, minimum 44px controls, base 16px/1.5 typography, visible focus styles, and text/background contrast ≥4.5:1.
36. **UI timing/motion:** Inject a 500ms API delay; loading feedback appears by 300ms. Under reduced-motion settings, nonessential animations/transitions are disabled.
37. **UI semantics:** Errors use `aria-describedby`; loading uses a live status region; charts have text labels and tabular values.
38. **Public limits:** Exhaust anonymous creation/rate limits; requests are rejected without additional run creation.
39. **Deployment smoke:** Public URL starts in REPLAY, exposes no keys, completes a recorded example, and shows inspectable trace and approval state.

The browser harness runs in a real browser with no library dependency and exports a revision-tagged JSON result. Node validates that artifact before distribution. Static checks alone must not be claimed to prove computed contrast, keyboard usability, or mobile layout; manual keyboard and screen-reader spot checks remain reviewer requirements.

---

## 12. Build order and definition of done

1. **Scaffold and contracts:** Repository, TypeScript build, seeded data, generic intake contracts, Node tests.
2. **Replay vertical slice:** In-memory runner, replay provider, deterministic decision, minimal UI and traces.
3. **Persistence:** D1 schema, leases, transactional checkpoints, crash/resume tests.
4. **Approval:** Authentication, ownership, approval queue, atomic simulated downstream write.
5. **LIVE path:** Provider adapters, pricing, reservations, retry/fallback, fail-closed tests.
6. **Quality:** Evaluation dataset, pinned outputs, release gate, security tests, accessibility harness.
7. **Kernel freeze:** Kernel is done when acceptance tests 1–38 pass and one generic template workflow runs against D1 without demo-specific branches in kernel code.
8. **First employer demo:** Copy template, add sourced findings, domain fixtures/rules, evaluation, ROI placeholders, adoption plan.
9. **Deploy and distribute:** Cloudflare deployment, smoke test 39, recorded video, two independent reviews.

After the freeze, add kernel features only when a demonstration cannot implement its requirement through contracts, steps, read-only tools, or configuration.

---

## 13. Risks and first cuts

| Risk | Mitigation |
|---|---|
| Kernel becomes a framework project | Linear steps, one proposal per run, no plugin loader |
| Replay gives a false impression of model quality | Persistent mode/provenance labels; separate LIVE evidence |
| Incorrect provider billing assumptions | Restricted models, conservative reservations, expired-price rejection |
| Crash causes duplicate model charges | Attempt ledger and retained reservations; disclose at-least-once behavior |
| Public traffic consumes Cloudflare resources | Rate limits, daily replay cap, TTL cleanup, account alerts |
| Employer narrative overstates evidence | Separate sourced facts and hypotheses; executive gate |
| Fixture refresh hides regressions | Reviewed diffs, immutable labels, disjoint release set |
| Approval becomes ceremonial | Evidence-linked proposal, immutable hash, explicit rejection |
| Accessibility claims exceed testing | Real-browser harness plus manual review |

**Cut first:** optional LLM judge, charts, custom company styling, multiple model steps, route-under-existing-site deployment, and additional demos.

**Do not cut:** server-side caps, role checks, approval enforcement, persistent state, replay labeling, recovery, deterministic evaluations, evidence disclaimers, or the simulated-only action boundary.