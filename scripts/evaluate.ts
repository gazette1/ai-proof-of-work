// Offline evaluation: runs every labeled case in REPLAY mode and writes a
// report with provenance. Usage: node scripts/evaluate.ts --demo _template
// This build has no LIVE evaluation or LIVE judge path; the judge is optional and off.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ReplayEvaluationHarness } from "../kernel/evaluation.ts";
import type { EvaluationReport, LabeledCase } from "../kernel/evaluation.ts";
import { argValue, demoDir, isMain, loadDemo, loadPolicyFile, readJsonl } from "../node/demo-loader.ts";
import { computeArtifactVersions, gitProvenance, readNormalized } from "../node/artifacts.ts";
import { sha256 } from "../kernel/contracts.ts";
import { renderReadmeBlock, renderReportMarkdown, replaceReadmeBlock } from "./report-format.ts";

const arg = argValue;

export async function evaluate(folder: string, generatedAt: string): Promise<EvaluationReport> {
  const dir = demoDir(folder);
  const demo = await loadDemo(folder);
  const cases = readJsonl(join(dir, "evaluation", "labels.jsonl")) as LabeledCase[];
  const harness = new ReplayEvaluationHarness();
  return harness.run({
    demo,
    cases,
    policy: loadPolicyFile(),
    versions: await computeArtifactVersions(folder),
    provenance: gitProvenance(),
    generatedAt,
    datasetHashes: {
      examples: await sha256(readNormalized(join(dir, "data", "examples.jsonl"))),
      labels: await sha256(readNormalized(join(dir, "evaluation", "labels.jsonl"))),
    },
  });
}

async function main(): Promise<void> {
  const folder = arg("--demo", "_template");
  if (process.argv.includes("--live")) {
    process.stderr.write("LIVE evaluation and LIVE judging are not enabled in this build.\n");
    process.exitCode = 2;
    return;
  }
  const report = await evaluate(folder, new Date().toISOString());
  const out = join(demoDir(folder), "evaluation", "reports");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "latest.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(out, "latest.md"), renderReportMarkdown(report));
  const readmePath = join(demoDir(folder), "README.md");
  if (existsSync(readmePath)) {
    const updated = replaceReadmeBlock(readFileSync(readmePath, "utf8").replace(/\r\n/g, "\n"), renderReadmeBlock(report));
    if (updated !== null) writeFileSync(readmePath, updated);
  }
  process.stdout.write(renderReportMarkdown(report));
}

if (isMain(import.meta.url)) await main();
