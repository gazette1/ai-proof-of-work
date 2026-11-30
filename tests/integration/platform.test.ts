// Tests that need Cloudflare tooling or a deployment. They are written down
// here so the gap is visible, and skipped with the reason.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../node/demo-loader.ts";

test(
  "32b. store parity against local Wrangler D1 (wrangler d1 execute --local)",
  { skip: "Requires Wrangler's local D1 runtime, which this offline build did not run. Store parity is covered against the node:sqlite D1 adapter in tests/kernel/quality.test.ts." },
  () => {}
);

test(
  "39. deployment smoke: public URL starts in REPLAY, exposes no keys, completes a recorded example, shows trace and approval state",
  { skip: "Build step 9 (deploy) is out of scope for this build. No deployment exists." },
  () => {}
);

test("the Pages adapter routes only BASE_PATH API paths to the kernel and reads secrets by binding name", () => {
  const adapter = readFileSync(join(ROOT, "functions", "[[path]].ts"), "utf8");
  assert.match(adapter, /startsWith\(`\$\{base\}\/api\/`\)/);
  assert.match(adapter, /context\.next\(\)/);
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPERATOR_PASSCODE", "APPROVER_PASSCODE", "IP_HASH_KEY"]) {
    assert.ok(adapter.includes(`env.${name}`), name);
  }
  assert.ok(!/console\.log\([^)]*env\./.test(adapter), "environment values are never logged");
});
