-- D1 schema v1 for the ai-proof-of-work kernel.
-- STRICT tables, integer millisecond timestamps, JSON columns checked with json_valid.
-- D1 enforces foreign keys by default; the node:sqlite adapter enables them explicitly.

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('visitor', 'operator', 'approver')),
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  demo_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL REFERENCES sessions (id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('REPLAY', 'LIVE')),
  workflow_version INTEGER NOT NULL,
  versions_json TEXT NOT NULL CHECK (json_valid(versions_json)),
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  state TEXT NOT NULL CHECK (state IN ('CREATED', 'RUNNING', 'WAITING_APPROVAL', 'SUCCEEDED', 'REJECTED', 'DEAD_LETTER')),
  next_step_index INTEGER NOT NULL CHECK (next_step_index >= 0),
  version INTEGER NOT NULL CHECK (version >= 1),
  lease_token TEXT,
  lease_expires_at INTEGER,
  dead_letter_code TEXT,
  dead_letter_reason TEXT,
  resume_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE steps (
  run_id TEXT NOT NULL REFERENCES runs (id),
  step_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('deterministic', 'model', 'proposal', 'simulation')),
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'COMPLETED', 'DEAD_LETTER')),
  input_hash TEXT NOT NULL,
  output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  output_hash TEXT,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  next_attempt_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  last_error_code TEXT,
  PRIMARY KEY (run_id, step_id),
  UNIQUE (run_id, ordinal)
) STRICT;

CREATE TABLE traces (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id),
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('step', 'provider', 'tool', 'approval', 'recovery')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  latency_ms INTEGER,
  provider TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  estimated_cost_micros INTEGER,
  reserved_cost_micros INTEGER NOT NULL CHECK (reserved_cost_micros >= 0),
  pricing_version TEXT,
  validation TEXT NOT NULL CHECK (validation IN ('PASS', 'FAIL', 'NOT_APPLICABLE')),
  approval_decision TEXT CHECK (approval_decision IS NULL OR approval_decision IN ('APPROVE', 'REJECT')),
  attributes_json TEXT NOT NULL CHECK (json_valid(attributes_json))
) STRICT;

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs (id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  proposal_json TEXT NOT NULL CHECK (json_valid(proposal_json)),
  proposal_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'APPROVED', 'REJECTED')),
  decided_by TEXT REFERENCES sessions (id),
  reason TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
) STRICT;

CREATE TABLE caps (
  scope TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  request_limit INTEGER NOT NULL CHECK (request_limit >= 0),
  dollar_limit_micros INTEGER NOT NULL CHECK (dollar_limit_micros >= 0),
  requests_used INTEGER NOT NULL CHECK (requests_used >= 0),
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros >= 0),
  settled_micros INTEGER NOT NULL CHECK (settled_micros >= 0),
  version INTEGER NOT NULL,
  PRIMARY KEY (scope, utc_day)
) STRICT;

CREATE TABLE provider_attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id),
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  scope TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESERVED', 'SUCCEEDED', 'INVALID_OUTPUT', 'OVER_BOUND', 'FAILED_TRANSIENT', 'FAILED_CONFIG', 'FAILED_REQUEST', 'UNKNOWN')),
  reserved_micros INTEGER NOT NULL CHECK (reserved_micros >= 0),
  settled_micros INTEGER CHECK (settled_micros IS NULL OR settled_micros >= 0),
  pricing_version TEXT NOT NULL,
  provider_request_id TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (run_id, step_id, attempt)
) STRICT;

CREATE TABLE rate_buckets (
  key_hash TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (key_hash, window_start)
) STRICT;

CREATE TABLE simulated_records (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs (id),
  approval_id TEXT NOT NULL UNIQUE REFERENCES approvals (id),
  synthetic INTEGER NOT NULL CHECK (synthetic = 1),
  target TEXT NOT NULL CHECK (target = 'demo-system'),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX runs_owner_created ON runs (owner_session_id, created_at);
CREATE INDEX runs_state_updated ON runs (state, updated_at);
CREATE UNIQUE INDEX runs_owner_demo_idempotency ON runs (owner_session_id, demo_id, idempotency_key);
CREATE INDEX traces_run_started ON traces (run_id, started_at, id);
CREATE INDEX approvals_state_created ON approvals (state, created_at);
CREATE INDEX provider_attempts_scope_day_status ON provider_attempts (scope, utc_day, status);
CREATE INDEX sessions_expires ON sessions (expires_at);
CREATE INDEX runs_expires ON runs (expires_at);
CREATE INDEX rate_buckets_expires ON rate_buckets (expires_at);
