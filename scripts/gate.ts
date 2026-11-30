// Release gate CLI. Usage: node scripts/gate.ts --demo _template [--report path] [--json-out path]
// Exits 0 only when every required check passes. Makes no network calls and
// never refreshes fixtures or reports.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRelease } from "../kernel/release-gate.ts";
import type { GateReport } from "../kernel/release-gate.ts";
import type { EvaluationReport, JudgeCalibrationReport, LabeledCase, Thresholds } from "../kernel/evaluation.ts";
import { demoDir, isMain, readJson, readJsonl } from "../node/demo-loader.ts";
import { computeArtifactVersions } from "../node/artifacts.ts";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return (i >= 0 ? process.argv[i + 1] : undefined) ?? fallback;
}

export async function runGate(folder: string, reportPath?: string): Promise<GateReport> {
  const dir = demoDir(folder);
  const path = reportPath ?? join(dir, "evaluation", "reports", "latest.json");
  let report: EvaluationReport | null = null;
  if (existsSync(path)) {
    try {
      report = readJson(path) as EvaluationReport;
    } catch {
      report = null;
    }
  }
  const thresholds = readJson(join(dir, "evaluation", "thresholds.json")) as Thresholds;
  const labels = readJsonl(join(dir, "evaluation", "labels.jsonl")) as LabeledCase[];
  const judgePath = join(dir, "evaluation", "reports", "judge-calibration.json");
  const judge = existsSync(judgePath) ? (readJson(judgePath) as JudgeCalibrationReport) : null;
  return checkRelease(report, thresholds, await computeArtifactVersions(folder), {
    expectedReleaseCaseIds: labels.filter((l) => l.split === "release").map((l) => l.caseId),
    judge,
  });
}

async function main(): Promise<void> {
  const folder = arg("--demo", "_template");
  const reportPath = arg("--report", "");
  const gate = await runGate(folder, reportPath || undefined);
  const out = arg("--json-out", "");
  if (out) writeFileSync(out, JSON.stringify(gate, null, 2) + "\n");
  process.stdout.write(JSON.stringify({ pass: gate.pass, failed: gate.checks.filter((c) => !c.pass) }, null, 2) + "\n\n");
  process.stdout.write(gate.markdown);
  process.exitCode = gate.pass ? 0 : 1;
}

if (isMain(import.meta.url)) await main();
