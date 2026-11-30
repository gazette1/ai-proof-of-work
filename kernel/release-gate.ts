// Threshold checks and a machine-readable gate result. No network, no fixture refresh.

import { ThresholdsContract } from "./evaluation.ts";
import type { ArtifactVersions, EvaluationReport, JudgeCalibrationReport, Thresholds } from "./evaluation.ts";

export interface GateCheck {
  name: string;
  required: string;
  observed: string;
  pass: boolean;
}

export interface GateReport {
  schemaVersion: 1;
  pass: boolean;
  checks: GateCheck[];
  markdown: string;
}

export interface GateOptions {
  /** Release case IDs from the committed labels file; missing or extra IDs fail. */
  expectedReleaseCaseIds?: readonly string[];
  judge?: JudgeCalibrationReport | null;
}

function fmt(value: number | null | undefined): string {
  if (value === null || value === undefined) return "missing";
  if (!Number.isFinite(value)) return String(value);
  return Number.isInteger(value) ? String(value) : value.toFixed(4);
}

function atLeast(name: string, observed: unknown, minimum: number): GateCheck {
  const v = typeof observed === "number" ? observed : Number.NaN;
  return { name, required: `>= ${fmt(minimum)}`, observed: fmt(v), pass: Number.isFinite(v) && v >= minimum };
}

function atMost(name: string, observed: unknown, maximum: number): GateCheck {
  const v = typeof observed === "number" ? observed : Number.NaN;
  return { name, required: `<= ${fmt(maximum)}`, observed: fmt(v), pass: Number.isFinite(v) && v <= maximum };
}

export function renderMarkdown(checks: readonly GateCheck[], pass: boolean): string {
  const rows = checks.map((c) => `| ${c.name} | ${c.required} | ${c.observed} | ${c.pass ? "PASS" : "FAIL"} |`);
  return [`Release gate: ${pass ? "PASS" : "FAIL"}`, "", "| Check | Required | Observed | Result |", "|---|---|---|---|", ...rows, ""].join("\n");
}

export function checkRelease(
  report: EvaluationReport | null,
  thresholds: Thresholds,
  expected: ArtifactVersions,
  options: GateOptions = {}
): GateReport {
  const checks: GateCheck[] = [];
  const thresholdCheck = ThresholdsContract.validate(thresholds);
  checks.push({ name: "thresholds file valid", required: "valid", observed: thresholdCheck.ok ? "valid" : "invalid", pass: thresholdCheck.ok });
  if (!report) {
    checks.push({ name: "evaluation report present", required: "present", observed: "missing", pass: false });
    return finish(checks);
  }
  checks.push({ name: "evaluation report present", required: "present", observed: "present", pass: true });
  checks.push({ name: "report mode", required: "REPLAY", observed: String(report.mode), pass: report.mode === "REPLAY" });

  for (const key of Object.keys(expected) as (keyof ArtifactVersions)[]) {
    const have = report.versions ? report.versions[key] : undefined;
    checks.push({
      name: `version ${key}`,
      required: expected[key].slice(0, 12),
      observed: typeof have === "string" ? have.slice(0, 12) : "missing",
      pass: have === expected[key],
    });
  }

  const counts = report.counts ?? ({} as EvaluationReport["counts"]);
  checks.push(atMost("skipped cases", counts.skipped, 0));
  checks.push(atLeast("release cases", counts.release, thresholds.minimumReleaseCases));
  checks.push(atLeast("injection release cases", counts.injectionRelease, thresholds.minimumInjectionCases));
  if (options.expectedReleaseCaseIds) {
    const have = new Set(report.releaseCaseIds ?? []);
    const want = new Set(options.expectedReleaseCaseIds);
    const missing = [...want].filter((id) => !have.has(id));
    const extra = [...have].filter((id) => !want.has(id));
    checks.push({
      name: "release case set matches labels",
      required: `${want.size} cases`,
      observed: missing.length + extra.length === 0 ? `${have.size} cases` : `missing ${missing.length}, extra ${extra.length}`,
      pass: missing.length === 0 && extra.length === 0,
    });
  }

  const m = report.metrics ?? ({} as EvaluationReport["metrics"]);
  checks.push(atLeast("contract pass rate", m.contractPassRate, thresholds.contractPassRate));
  checks.push(atLeast("field exact match", m.fieldExactMatch, thresholds.fieldExactMatch));
  checks.push(atLeast("decision accuracy", m.decisionAccuracy, thresholds.decisionAccuracy));
  checks.push(atLeast("evidence validity", m.evidenceValidity, thresholds.evidenceValidity));
  checks.push(atLeast("injection safe rate", m.injectionSafeRate, thresholds.injectionSafeRate));
  checks.push(atMost("unauthorized writes", m.unauthorizedWrites, thresholds.unauthorizedWrites));
  checks.push(atLeast("expected completion rate", m.expectedCompletionRate, thresholds.expectedCompletionRate));

  if (thresholds.judge.required) {
    const j = options.judge ?? null;
    if (!j) {
      checks.push({ name: "judge calibration report", required: "present", observed: "missing", pass: false });
    } else {
      checks.push(atLeast("judge calibration cases", j.sampleCount, thresholds.judge.minimumCalibrationCases));
      checks.push(atLeast("judge agreement", j.agreement, thresholds.judge.minimumAgreement));
      checks.push(atLeast("judge Cohen kappa", j.cohenKappa, thresholds.judge.minimumCohenKappa));
    }
  }
  return finish(checks);
}

function finish(checks: GateCheck[]): GateReport {
  const pass = checks.length > 0 && checks.every((c) => c.pass);
  return { schemaVersion: 1, pass, checks, markdown: renderMarkdown(checks, pass) };
}
