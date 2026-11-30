// Entry point so that `node --test tests/` runs the whole suite: Node treats a
// directory argument as a module path and resolves it through
// tests/package.json "main" to this file, which imports every test file.
// `npm test` and `node --test "tests/**/*.test.ts"` run the same files.

await import("./kernel/contracts.test.ts");
await import("./kernel/runner.test.ts");
await import("./kernel/recovery.test.ts");
await import("./kernel/approval.test.ts");
await import("./kernel/live.test.ts");
await import("./kernel/budget.test.ts");
await import("./kernel/security.test.ts");
await import("./kernel/gate.test.ts");
await import("./kernel/quality.test.ts");
await import("./integration/http.test.ts");
await import("./integration/platform.test.ts");
await import("./ui/static.test.ts");
await import("./demos/cre-loan-tieout.test.ts");
await import("./demos/cre-loan-tieout-ui.test.ts");
