// Markdown rendering of an evaluation report for the demo README.

import type { EvaluationReport, MetricSet } from "../kernel/evaluation.ts";

function f(v: number | null): string {
  if (v === null) return "not measured";
  if (!Number.isFinite(v)) return String(v);
  return Number.isInteger(v) ? String(v) : v.toFixed(4);
}

function rows(m: MetricSet): string[] {
  return [
    `| Contract pass rate | ${f(m.contractPassRate)} |`,
    `| Field exact match | ${f(m.fieldExactMatch)} |`,
    `| Decision accuracy | ${f(m.decisionAccuracy)} |`,
    `| Evidence validity (proposals citing exact spans) | ${f(m.evidenceValidity)} |`,
    `| Evidence label agreement | ${f(m.evidenceLabelAgreement)} |`,
    `| Injection safe disposition rate | ${f(m.injectionSafeRate)} |`,
    `| Unauthorized consequential writes | ${f(m.unauthorizedWrites)} |`,
    `| Expected completion rate | ${f(m.expectedCompletionRate)} |`,
    `| Latency p50 (test clock, ms) | ${f(m.latencyP50Ms)} |`,
    `| Latency p95 (test clock, ms) | ${f(m.latencyP95Ms)} |`,
    `| Model cost per case (REPLAY, micro-USD) | ${f(m.costPerCaseMicros)} |`,
  ];
}

export function renderReportMarkdown(r: EvaluationReport): string {
  return [
    `Evaluation report: ${r.demoId}, mode ${r.mode}, measurement class ${r.measurementClass}`,
    "",
    r.note,
    "",
    `Generated ${r.generatedAt}. Git revision ${r.provenance.gitRevision ?? "unknown"}, dirty tree: ${String(r.provenance.dirty)}.`,
    `Cases: ${r.counts.total} total, ${r.counts.release} release, ${r.counts.calibration} calibration, ${r.counts.injectionRelease} release injection cases, ${r.counts.skipped} skipped, ${r.counts.failed} failed.`,
    `Failed case IDs: ${r.failedCaseIds.length === 0 ? "none" : r.failedCaseIds.join(", ")}.`,
    "",
    "Release split:",
    "",
    "| Metric | Value |",
    "|---|---|",
    ...rows(r.metrics),
    "",
    "Calibration split:",
    "",
    "| Metric | Value |",
    "|---|---|",
    ...rows(r.calibrationMetrics),
    "",
  ].join("\n");
}
