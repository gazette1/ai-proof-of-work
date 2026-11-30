// Validates browser-harness results exported by ui/a11y-check.ts before distribution.
// Usage: node scripts/validate-a11y.ts result-375.json result-1280.json [--revision <git sha>]
// Requires one passing result at 375px width and one at 1280px width for the given revision.

import { readFileSync } from "node:fs";
import { isMain } from "../node/demo-loader.ts";
import { gitProvenance } from "../node/artifacts.ts";

export interface A11yArtifact {
  schemaVersion: 1;
  revision: string;
  viewport: { width: number; height: number };
  checks: { name: string; pass: boolean; detail: string }[];
  pass: boolean;
}

const REQUIRED = [
  "no horizontal overflow",
  "base font size 16px",
  "base line height 1.5",
  "controls at least 44px",
  "visible focus styles",
  "text contrast at least 4.5:1",
  "inputs have visible labels",
];

export function validateA11y(results: unknown[], revision: string): { pass: boolean; problems: string[] } {
  const problems: string[] = [];
  const widths = new Set<number>();
  for (const [i, raw] of results.entries()) {
    const r = raw as Partial<A11yArtifact>;
    if (r.schemaVersion !== 1) problems.push(`result ${i}: schemaVersion must be 1`);
    if (r.revision !== revision) problems.push(`result ${i}: revision ${String(r.revision)} does not match ${revision}`);
    if (!r.viewport || typeof r.viewport.width !== "number") problems.push(`result ${i}: viewport missing`);
    else widths.add(r.viewport.width);
    const names = new Set((r.checks ?? []).map((c) => c.name));
    for (const req of REQUIRED) if (!names.has(req)) problems.push(`result ${i}: missing check "${req}"`);
    for (const c of r.checks ?? []) if (!c.pass) problems.push(`result ${i} at ${String(r.viewport?.width)}px: ${c.name} failed (${c.detail})`);
    if (r.pass !== true) problems.push(`result ${i}: overall result is not a pass`);
  }
  for (const w of [375, 1280]) if (!widths.has(w)) problems.push(`no result at ${w}px width`);
  return { pass: problems.length === 0, problems };
}

async function main(): Promise<void> {
  const files = process.argv.slice(2).filter((a) => !a.startsWith("--") && a !== process.argv[process.argv.indexOf("--revision") + 1]);
  const ri = process.argv.indexOf("--revision");
  const revision = (ri >= 0 ? process.argv[ri + 1] : undefined) ?? gitProvenance().gitRevision ?? "unknown";
  const results = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as unknown);
  const v = validateA11y(results, revision);
  process.stdout.write(v.pass ? "accessibility harness results pass\n" : `accessibility harness results fail:\n${v.problems.join("\n")}\n`);
  process.exitCode = v.pass ? 0 : 1;
}

if (isMain(import.meta.url)) await main();
