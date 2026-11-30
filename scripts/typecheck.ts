// Strict type check with the already-installed TypeScript compiler.
// Usage: node scripts/typecheck.ts

import { runTool } from "./toolchain.ts";

const r = runTool("tsc", ["-p", "tsconfig.json"]);
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.stdout.write(r.status === 0 ? "typecheck passed\n" : "typecheck failed\n");
process.exitCode = r.status;
