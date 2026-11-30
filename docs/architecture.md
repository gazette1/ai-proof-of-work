# Architecture and operational decisions

This document records how the kernel implements `docs/KERNEL-SPEC.md`, where it departs from the specification, and the status of each acceptance test.

## Components

```text
Browser (ui/)  same-origin JSON API, session cookie, CSRF header
  |
functions/[[path]].ts  Pages adapter: BASE_PATH/api/* to the kernel, other paths to static assets
  |
kernel/http.ts  routing, validation, sessions, rate limits, status mapping
  |
kernel/workflow.ts  KernelRunner: lease, one unit of work, fenced checkpoint
  |-- kernel/store-d1.ts or kernel/store-memory.ts   authoritative state
  |-- kernel/provider-replay.ts                       exact-match fixtures, no transport
  |-- kernel/provider-openai.ts, provider-anthropic.ts plain fetch, fixed hosts
  |-- kernel/tools.ts                                 allowlisted read-only tools
  |-- kernel/approvals.ts                             proposals, decisions, simulated write
  |-- kernel/limits.ts, pricing.ts                    reservations, settlement, rate limits
  `-- kernel/tracing.ts                               trace events, redaction, safe logs
```

## One unit of work

Each `advance` call:

1. Loads the run and authorizes the caller. Runs the caller may not see return 404.
2. Returns without work when the run is terminal, waiting for approval, dead-lettered, or inside a persisted backoff window.
3. Acquires a 45 second lease with one conditional update on version, state, and lease expiry. A second concurrent caller receives 409 `RUN_BUSY`.
4. Recovers abandoned work from an expired holder: open traces close as `INTERRUPTED` with unknown usage, `RESERVED` attempts become `UNKNOWN` and keep their full reservation, and `RUNNING` steps return to `PENDING`.
5. Rebuilds completed step outputs, validating each against its contract on read.
6. Runs one step. A model step makes at most one provider attempt.
7. Commits through a fenced checkpoint: step state, output, trace finalization, attempt settlement, optional approval insert, and run cursor move in one transaction.

### Fencing in D1

D1 batches are transactions, but a later statement cannot see whether an earlier statement changed a row. Each fenced batch therefore starts with a statement that swaps the run's lease token for a unique commit marker only when every precondition holds (token, version, unexpired lease, step state, and for proposals no existing approval). Every later statement is guarded on that marker, and the final statement clears it. If the first statement changes nothing, the batch changes nothing. The in-memory store performs the same checks and writes synchronously inside one call.

### Budget admission

A reservation inserts the attempt ledger row with `INSERT ... SELECT ... FROM caps WHERE requests_used + 1 <= request_limit AND settled_micros + reserved_micros + :new <= dollar_limit_micros`, then increments the cap row only if that attempt row exists, then inserts the open provider trace. All three run in one batch under the run's lease fence. Settlement is conditional on `status = 'RESERVED'`, so a second settlement changes nothing. Settlement happens inside the step checkpoint, so a crash between response and commit leaves the attempt `RESERVED`, and recovery marks it `UNKNOWN` with the full reservation retained.

## Departures from the specification

| Specification | Implementation | Reason |
|---|---|---|
| One development dependency, TypeScript, pinned in `package-lock.json` | No dependencies and no lock file; tsc 5.9.3 and esbuild 0.17.19 are used from an existing installation | The build was offline and could not install packages. Paths are documented in `CONTRIBUTING.md`. |
| Explicit `.js` import paths; `generated/` holds compiled JS for Node tests | Explicit `.ts` import paths; Node 24 runs TypeScript directly; `generated/` holds the bundled demo module and browser JS | Node type stripping removes the need for compiled Node output. |
| Scripts named `*.mjs` | Scripts are `*.ts` | Same type checking for scripts as for kernel code. |
| `Runner.create` returns `RunRecord` | Returns `{ run, created }` | The HTTP layer needs to distinguish 201 from an idempotent 200. |
| `ApprovalQueue.propose` persists a proposal | The proposal is inserted inside the proposal step's checkpoint | Step completion, proposal insert, and the move to `WAITING_APPROVAL` must be one transaction. |
| `applyToSimulation(runId, leaseToken)` | `applyToSimulation(runId, fence, stepId, startedAt)` | The write is fenced on lease token and run version, not token alone. |
| `decide(actor, id, revision, decision, reason)` | Adds `expectedProposalHash` | The API requires the hash the approver reviewed. |
| `StepContext` fields as listed | Adds `model(request)`, one provider attempt per advance | Keeps the step signature while the runner controls retries, fallback, and budget. |
| `StateStore` lists run methods | Adds session, approval, ledger, rate limit, recovery, and cleanup methods | One store per deployment holds all authoritative state. |
| Pricing entries as listed | Adds `billingMode: "standard-text"`; pricing table has `schemaVersion` and nullable `verifiedAt` | Unsupported billing must fail closed. The committed table is empty and unverified. |
| Banner text uses an em dash | `REPLAY: recorded or authored fixture; no model API calls` | Repository writing rules exclude em dashes. |
| Fixture `response.provider` is a provider name; tokens are numbers | Authored fixtures use provider `authored` and `null` tokens | Authored fixtures have no recorded usage; zeros would look like measurements. |
| Login: 5 failures per 15 minutes | 5 attempts per 15 minutes, success included | Counting before verification is atomic and stricter. |
| D1 integration tests against local Wrangler D1 | Tests run against a D1-compatible adapter over `node:sqlite` | Wrangler was not available offline. The Wrangler test is present and skipped. |
| Recording script `record-fixtures.mjs` and optional LIVE judge in `evaluate` | Not included; `evaluate --live` exits with an error | No network access in this build. The judge calibration code and gate checks exist. |
| Charts in the UI | A captioned trace table only | Charts are on the specification's cut-first list. |

Additional decisions:

- A model step that receives contract-invalid output from the fallback dead-letters with `MODEL_OUTPUT_INVALID` rather than retrying the fallback.
- A provider `400` dead-letters with `MODEL_REQUEST_REJECTED` and does not fall back.
- A proposal step that returns `null` (the template's `REJECT` disposition) completes the run as `SUCCEEDED` with no approval and no write.
- A stored proposal whose hash no longer matches dead-letters the run with `PROPOSAL_TAMPERED` at the write step.
- Usage above the reserved bound settles as `OVER_BOUND` and blocks further LIVE reservations for that scope and day.
- Each run counts against an active-run limit of 3 per session; dead-lettered runs do not count.
- Expired runs, rate buckets, and unreferenced sessions are deleted in batches of 25 when a new visitor session starts, and through `scripts/cleanup-sql.ts`.
- The evaluation latency figures are test-clock values. The clock does not advance inside one advance call, so per-trace latency in the evaluation is 0 ms. This is reported, not hidden.

## Acceptance tests (section 11)

| # | Test | Status | Location |
|---|---|---|---|
| 1 | Contract boundaries | Pass | tests/kernel/contracts.test.ts |
| 2 | Evidence | Pass | tests/kernel/contracts.test.ts |
| 3 | Deterministic logic | Pass | tests/kernel/contracts.test.ts |
| 4 | State transitions | Pass | tests/kernel/runner.test.ts |
| 5 | Idempotent creation | Pass | tests/kernel/runner.test.ts, tests/integration/http.test.ts |
| 6 | Concurrent advance | Pass | tests/kernel/runner.test.ts |
| 7 | Crash before dispatch | Pass | tests/kernel/recovery.test.ts |
| 8 | Crash after response, before commit | Pass | tests/kernel/recovery.test.ts |
| 9 | Crash after commit | Pass | tests/kernel/recovery.test.ts |
| 10 | Lease fencing | Pass | tests/kernel/runner.test.ts |
| 11 | Retry | Pass | tests/kernel/live.test.ts |
| 12 | Fallback | Pass | tests/kernel/live.test.ts |
| 13 | Non-transient input error | Pass | tests/kernel/live.test.ts |
| 14 | Request cap race | Pass | tests/kernel/budget.test.ts |
| 15 | Dollar cap race | Pass | tests/kernel/budget.test.ts |
| 16 | Fail closed | Pass | tests/kernel/live.test.ts |
| 17 | Settlement | Pass | tests/kernel/budget.test.ts |
| 18 | UTC boundary | Pass | tests/kernel/budget.test.ts |
| 19 | Replay determinism | Pass | tests/kernel/runner.test.ts |
| 20 | Replay isolation | Pass | tests/kernel/runner.test.ts |
| 21 | Replay mismatch | Pass | tests/kernel/runner.test.ts |
| 22 | Authorization | Pass | tests/kernel/approval.test.ts, tests/integration/http.test.ts |
| 23 | Approval immutability | Pass | tests/kernel/approval.test.ts |
| 24 | Simulation enforcement | Pass | tests/kernel/approval.test.ts |
| 25 | Rejection | Pass | tests/kernel/approval.test.ts |
| 26 | Injection | Pass | tests/kernel/security.test.ts |
| 27 | Trace completeness | Pass | tests/kernel/security.test.ts |
| 28 | Redaction | Pass | tests/kernel/security.test.ts |
| 29 | Evaluation gate | Pass | tests/kernel/gate.test.ts |
| 30 | Judge gate | Pass | tests/kernel/gate.test.ts |
| 31 | Regression | Pass | tests/kernel/quality.test.ts |
| 32 | Store parity | Pass against node:sqlite D1; skipped against local Wrangler D1 | tests/kernel/quality.test.ts, tests/integration/platform.test.ts |
| 33 | Seed reproducibility | Pass | tests/kernel/quality.test.ts |
| 34 | UI static checks | Pass | tests/ui/static.test.ts |
| 35 | UI browser checks | Harness and result validator present and tested; real-browser run skipped | tests/ui/static.test.ts |
| 36 | UI timing and motion | Node timing and CSS checks pass; real-browser run skipped | tests/ui/static.test.ts |
| 37 | UI semantics | Pass (static) | tests/ui/static.test.ts |
| 38 | Public limits | Pass | tests/integration/http.test.ts |
| 39 | Deployment smoke | Skipped; build step 9 is out of scope | tests/integration/platform.test.ts |

Tests 1 to 33 and 38 run on both the memory store and the node:sqlite D1 adapter where storage is involved. Static UI checks do not prove computed contrast, keyboard usability, or mobile layout; manual keyboard and screen-reader review remain reviewer requirements.

## First demonstration: CRE loan-file tie-out (after the kernel freeze)

`demos/cre-loan-tieout` was built without changing any file in `kernel/`. Everything it needed was met through contracts, steps, one read-only tool, and configuration. Changes outside the demo folder:

| File | Change | Reason |
|---|---|---|
| `node/demo-loader.ts` | Registers the demo; adds `selectedDemoFolder()` and `argValue()` (last flag wins) | The contributing checklist requires registration; `npm run x -- --demo y` must override a script's default |
| `node/artifacts.ts` | The workflow hash also covers other top-level demo modules (`documents.ts`, `rules.ts`, `cases.ts`, `roi.ts`); the data hash covers `data/servicing.jsonl` when present | Rule and parser changes must invalidate the evaluation report. Template hashes are unchanged |
| `scripts/build.ts` | Renders the selected-demo module for this demo; bundles `demos/<folder>/ui/app.ts` and copies `demo.css` when a demo ships its own page | The demo's page needs tables, source links, and the approval panel the generic page does not have |
| `scripts/generate-data.ts`, `evaluate.ts`, `gate.ts`, `check-generated.ts`, `update-snapshots.ts`, `node/serve.ts` | Accept this demo; `check-generated` checks `generated/` only for the selected demo; `evaluate` regenerates a marked README table | One `generated/` directory serves one deployment |
| `scripts/report-format.ts` | Adds the README evaluation block renderer | The README table is harness output, not hand-typed |
| `config/policy.json` | `maxActiveRuns` 3 to 16; `advanceRead` 60 to 120 per minute | A visitor's runs wait for approval and stay active, so 3 blocked the fourth file; each file takes about 17 reads and advances |
| `tests/integration/http.test.ts` | The active-run limit test pins its own limit of 3 | It previously relied on the old default |
| `package.json` | Scripts default to the CRE demo and gate both demos | CI runs `npm run gate` and `npm run check-generated` |

Kernel behaviors the demo relies on, stated so a reviewer can check them:

- The interruption scenario uses a retryable tool error. After three step attempts the run dead-letters with `STEP_FAILED`, which is resumable. Resume does not reset the step's attempt count, so a failure after resume dead-letters at once; the demo's outage window (6 seconds after intake) is shorter than the time a visitor takes to press Resume.
- Step latency in traces is measured from the step's first start, so later attempts show cumulative time.
- Proposal evidence offsets are capped at 12,000 characters by the kernel. The demo's loan files reach about 14,300 characters, so proposal evidence includes only spans inside the cap (figure sources and most exception rows); every citation still appears in the payload and the page by locator.
- The evaluation harness checks proposal evidence against `input.text`, so the loan file carries its documents as one text layer with a locator on every line.
