# Contributing

## Toolchain

- Node 24 or later runs the TypeScript sources directly through type stripping. Keep code to the erasable subset: no enums, namespaces, parameter properties, or other syntax that needs code generation.
- Imports use explicit `.ts` paths. tsconfig sets `allowImportingTsExtensions`, `noEmit`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`.
- Tests use `node:test` and `node:assert/strict` only.
- There are no npm dependencies. `package.json` holds scripts only and there is no lock file.

### Compiler paths

Type checking uses TypeScript 5.9.3 and bundling uses esbuild 0.17.19. Neither is installed in this repository. `scripts/toolchain.ts` looks for them in this order:

1. The `TSC_PATH` and `ESBUILD_PATH` environment variables.
2. `node_modules/.bin/tsc` and `node_modules/.bin/esbuild` inside this repository.
3. The sibling checkout `..\Case Study\node_modules\.bin\tsc.cmd` and `..\Case Study\node_modules\.bin\esbuild.cmd`.

On the build machine these resolve to:

```text
C:\Users\harri\Documents\Case Study\node_modules\.bin\tsc.cmd
C:\Users\harri\Documents\Case Study\node_modules\.bin\esbuild.cmd
```

CI installs the same versions without saving them (see `.github/workflows/ci.yml`).

## Commands

| Command | Purpose |
|---|---|
| `npm test` | All Node tests |
| `npm run typecheck` | Strict type check |
| `npm run generate-data` | Regenerate seeded data, labels, and authored fixtures |
| `npm run evaluate` | Offline REPLAY evaluation report |
| `npm run gate` | Release gate over the committed report |
| `npm run build` | Generated demo module, browser bundles, and `dist/` |
| `npm run check-generated` | Fail on stale generated files or a stale report |
| `npm run update-snapshots` | Rewrite regression snapshots after a reviewed, intended change |

Any change to `kernel/`, `config/policy.json`, `config/pricing.json`, or a demo's data, prompts, workflow, or fixtures changes the artifact hashes. Run `npm run evaluate` and commit the new report, or the gate fails.

## New demo checklist

1. Copy `demos/_template` to `demos/<employer-slug>`. Do not edit or fork kernel files.
2. Write the demo's contracts, workflow steps, deterministic rules, and prompts.
3. Set the generator seed and case counts in `data/generator.json`; include adversarial cases.
4. Generate data, then write or record fixtures. Label cases from the case definition, not from the code under test.
5. Fill `README.md` sections, `roi.json` (unknown values stay `null`), `adoption.md`, `threat-model.md`, and `video-script.md`.
6. Register the demo in `node/demo-loader.ts` and `scripts/build.ts`. A demo may ship its own page in `demos/<slug>/ui/` (`index.html`, `app.ts`, optional `demo.css`); the build uses it instead of the kernel page. `demos/cre-loan-tieout` is the worked example.
7. Run tests, evaluation, gate, and `check-generated`. Commit the report.
8. Two reviewers complete `review.json` against `docs/reviewer-gates.md` before distribution.

## Fixture refresh policy

- Recording uses synthetic inputs only, explicit request and dollar limits, and credentials from the local environment. This build includes no recording script; fixtures are authored by the generator and marked `origin: "authored"`.
- Candidate fixtures go to an untracked directory (`.candidate-fixtures/` is ignored). Remove provider request IDs and review for secrets or real data before committing.
- Never change labels to fit outputs. Re-run tests, evaluation, and the gate after any fixture change.

## Writing rules

Plain factual sentences. No em dashes or en dashes, no exclamation points, no marketing language. Do not claim results that a test or report did not produce.
