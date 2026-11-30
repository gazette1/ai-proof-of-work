// Detect stale committed generated artifacts: the bundled demo module, the
// compiled browser JavaScript, the seeded data and fixtures, and the
// evaluation report's pinned artifact versions.
// Usage: node scripts/check-generated.ts --demo _template

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ROOT, argValue, demoDir, isMain, readJson, selectedDemoFolder } from "../node/demo-loader.ts";
import { computeArtifactVersions } from "../node/artifacts.ts";
import type { EvaluationReport } from "../kernel/evaluation.ts";
import { bundleBrowser, renderSelectedDemo } from "./build.ts";
import { renderGenerated } from "./generate-data.ts";

const arg = argValue;

function read(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : null;
}

export async function checkGenerated(folder: string): Promise<string[]> {
  const stale: string[] = [];
  // generated/ holds one selected demo; its bundle is checked only for that demo.
  if (selectedDemoFolder() === folder) {
    if (read(join(ROOT, "generated", "selected-demo.ts")) !== renderSelectedDemo(folder)) stale.push("generated/selected-demo.ts");
    const tmp = join(ROOT, "dist-check", "ui");
    rmSync(tmp, { recursive: true, force: true });
    bundleBrowser(tmp, folder);
    for (const js of ["app.js", "a11y-check.js"]) {
      if (read(join(ROOT, "generated", "ui", js)) !== read(join(tmp, js))) stale.push(`generated/ui/${js}`);
    }
    rmSync(join(ROOT, "dist-check"), { recursive: true, force: true });
  }
  for (const [path, content] of Object.entries(await renderGenerated(folder))) {
    if (read(path) !== content) stale.push(path.slice(ROOT.length + 1).split("\\").join("/"));
  }
  const reportPath = join(demoDir(folder), "evaluation", "reports", "latest.json");
  if (!existsSync(reportPath)) {
    stale.push("evaluation report missing");
  } else {
    const report = readJson(reportPath) as EvaluationReport;
    const now = await computeArtifactVersions(folder);
    for (const [k, v] of Object.entries(now)) {
      if ((report.versions as unknown as Record<string, string>)[k] !== v) stale.push(`evaluation report version ${k}`);
    }
  }
  return stale;
}

async function main(): Promise<void> {
  const stale = await checkGenerated(arg("--demo", "_template"));
  if (stale.length === 0) process.stdout.write("generated artifacts are current\n");
  else process.stderr.write(`stale generated artifacts:\n${stale.map((s) => `  ${s}`).join("\n")}\nRun npm run generate-data, npm run build, and npm run evaluate, then review and commit.\n`);
  process.exitCode = stale.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url)) await main();
