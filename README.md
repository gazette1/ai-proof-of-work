# ai-proof-of-work

This repository holds one small workflow kernel and a template for per-employer demonstrations built on it. The kernel runs a linear, resumable workflow: validate input, call a model through a provider interface, apply deterministic rules, queue a proposed action for human approval, and write only to a simulated downstream system after approval.

## Status and evidence disclaimer

- Build steps 1 to 7 of `docs/KERNEL-SPEC.md` are implemented: contracts, the REPLAY vertical slice, D1 persistence, approval, the LIVE path, quality gates, and the kernel freeze check.
- No employer demonstration exists yet. The only workflow is the generic template in `demos/_template`.
- Nothing is deployed. No model API has been called by this repository. LIVE adapters were tested only against local fake fetch functions.
- All data is synthetic, produced by a seeded generator, and every record carries `synthetic: true`.
- The REPLAY fixtures are authored by the generator, not recorded from a model. The evaluation therefore measures reproducible kernel and rule behavior, not model quality.

## Demo index

| Demo | Folder | Status |
|---|---|---|
| Generic document intake (template) | `demos/_template` | Template only. Not an employer demonstration. Not deployed. |

## What the kernel provides

- Hand-written contracts with runtime validators that reject unknown keys and return JSON Pointer errors (`kernel/contracts.ts`).
- A runner that completes at most one step or one provider attempt per request, under a 45 second lease, with fenced transactional checkpoints (`kernel/workflow.ts`).
- Two stores with the same atomic semantics: D1 SQL (`kernel/store-d1.ts`) and in-memory (`kernel/store-memory.ts`).
- REPLAY, OpenAI, and Anthropic providers behind one interface; REPLAY has no network path (`kernel/provider-*.ts`).
- Retry with capped backoff, fallback on exhaustion or invalid output, and dead letters with recovery instructions.
- Per-attempt budget reservations against daily request and dollar caps, settled from reported usage, failing closed.
- An approval queue with immutable, hash-checked proposals and an exactly-once simulated write.
- Traces for every step and attempt with latency, tokens, cost, validation, and approval decision; unknown usage stays null.
- Sessions, passcode roles, CSRF and origin checks, rate limits, and a deterministic prompt-injection scanner.
- An offline evaluation harness and a release gate that fails on threshold breaches or stale artifact hashes.

## Run locally

Requirements: Node 24 or later. No package installation is needed to run tests. Type checking and bundling use an existing TypeScript and esbuild installation; see `CONTRIBUTING.md`.

```text
npm test                      # node --test over tests/**/*.test.ts (also: node --test tests/)
npm run typecheck             # strict tsc, no emit
npm run generate-data         # seeded synthetic examples, labels, and authored fixtures
npm run evaluate              # offline REPLAY evaluation; writes demos/_template/evaluation/reports/latest.json
npm run gate                  # release gate; exits 1 on any failed check
npm run build                 # generated/selected-demo.ts, generated/ui/*.js, and dist/
npm run check-generated       # fails if committed generated files or the report are stale
npm run serve                 # local server on 127.0.0.1:8788 over node:sqlite (not run during this build)
```

## Repository layout

```text
kernel/        workflow kernel (no demo-specific code)
demos/         demo folders; _template is copied for each new demo
ui/            HTML, CSS tokens, TypeScript UI, browser accessibility harness
functions/     Cloudflare Pages Functions adapter
migrations/    D1 schema
config/        policy.json (limits, retries) and pricing.json (empty until verified)
scripts/       build, data generation, evaluation, gate, checks
node/          Node-only helpers: node:sqlite D1 adapter, demo loader, local server
generated/     committed build output; never edited by hand
tests/         node:test suites for kernel, integration, and UI static checks
docs/          specification, architecture, deployment, reviewer gates
```

## Test results

The last full run of `node --test tests/` in this build reported 117 tests: 113 passed, 0 failed, 4 skipped. The skipped tests need a real browser, local Wrangler D1, or a deployment. `docs/architecture.md` lists each acceptance test and its status.

## Limits and non-claims

This repository makes no claim of production use, verified savings, employer endorsement, or model quality. Pricing is empty until an owner verifies current provider prices, so LIVE mode is disabled by default.
