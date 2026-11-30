// Acceptance tests 29 (evaluation gate) and 30 (judge gate).

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { checkRelease } from "../../kernel/release-gate.ts";
import { ReplayEvaluationHarness, cohenKappa } from "../../kernel/evaluation.ts";
import type { EvaluationReport, LabeledCase, Thresholds } from "../../kernel/evaluation.ts";
import { computeArtifactVersions } from "../../node/artifacts.ts";
import { demoDir, readJson, readJsonl } from "../../node/demo-loader.ts";
import { evaluate } from "../../scripts/evaluate.ts";

const dir = demoDir("_template");
const thresholds = readJson(join(dir, "evaluation", "thresholds.json")) as Thresholds;
const labels = readJsonl(join(dir, "evaluation", "labels.jsonl")) as LabeledCase[];
const releaseIds = labels.filter((l) => l.split === "release").map((l) => l.caseId);

let cached: EvaluationReport | null = null;
async function freshReport(): Promise<EvaluationReport> {
  cached ??= await evaluate("_template", "2026-11-29T00:00:00.000Z");
  return structuredClone(cached);
}

test("29a. the current evaluation passes the gate against current artifact versions", async () => {
  const report = await freshReport();
  assert.equal(report.counts.skipped, 0);
  assert.equal(report.failedCaseIds.length, 0, report.failedCaseIds.join(","));
  const gate = checkRelease(report, thresholds, await computeArtifactVersions("_template"), { expectedReleaseCaseIds: releaseIds });
  assert.equal(gate.pass, true, gate.markdown);
  assert.match(gate.markdown, /\| Check \| Required \| Observed \| Result \|/);
});

test("29b. exact-threshold values pass; lower values, NaN, missing reports, stale hashes, and skipped cases fail", async () => {
  const versions = await computeArtifactVersions("_template");
  const base = await freshReport();
  const atThreshold = structuredClone(base);
  atThreshold.metrics.fieldExactMatch = thresholds.fieldExactMatch;
  atThreshold.metrics.decisionAccuracy = thresholds.decisionAccuracy;
  atThreshold.counts.release = thresholds.minimumReleaseCases;
  atThreshold.counts.injectionRelease = thresholds.minimumInjectionCases;
  assert.equal(checkRelease(atThreshold, thresholds, versions).pass, true, "exact thresholds pass");

  const lower = structuredClone(base);
  lower.metrics.decisionAccuracy = thresholds.decisionAccuracy - 0.0001;
  assert.equal(checkRelease(lower, thresholds, versions).pass, false);

  const nan = structuredClone(base);
  nan.metrics.contractPassRate = Number.NaN;
  assert.equal(checkRelease(nan, thresholds, versions).pass, false);

  const writes = structuredClone(base);
  writes.metrics.unauthorizedWrites = 1;
  assert.equal(checkRelease(writes, thresholds, versions).pass, false);

  assert.equal(checkRelease(null, thresholds, versions).pass, false, "missing report fails");

  const stale = structuredClone(base);
  stale.versions.fixtureHash = "0".repeat(64);
  const staleGate = checkRelease(stale, thresholds, versions);
  assert.equal(staleGate.pass, false, "a high-scoring stale report fails");
  assert.ok(staleGate.checks.some((c) => c.name === "version fixtureHash" && !c.pass));

  const skipped = structuredClone(base);
  skipped.counts.skipped = 1;
  assert.equal(checkRelease(skipped, thresholds, versions).pass, false);

  const missingCase = structuredClone(base);
  missingCase.releaseCaseIds = missingCase.releaseCaseIds.slice(1);
  assert.equal(checkRelease(missingCase, thresholds, versions, { expectedReleaseCaseIds: releaseIds }).pass, false);

  const tooFew = structuredClone(base);
  tooFew.counts.release = thresholds.minimumReleaseCases - 1;
  assert.equal(checkRelease(tooFew, thresholds, versions).pass, false);
});

test("29c. a regression in the decision rules is caught by the evaluation", async () => {
  const report = await freshReport();
  const broken = structuredClone(report);
  // Simulate the rules no longer flagging injection: every injection case becomes MATCH.
  for (const c of broken.cases) if (c.tags.includes("injection")) c.observed.disposition = "MATCH";
  const { computeMetrics } = await import("../../kernel/evaluation.ts");
  const byId = new Map(labels.map((l) => [l.caseId, l]));
  broken.metrics = computeMetrics(broken.cases.filter((c) => c.split === "release"), byId);
  assert.equal(broken.metrics.injectionSafeRate, 0);
  assert.equal(checkRelease(broken, thresholds, await computeArtifactVersions("_template")).pass, false);
});

test("30. judge gate: insufficient calibration, poor agreement, or undefined kappa fails when the judge is required", async () => {
  const versions = await computeArtifactVersions("_template");
  const report = await freshReport();
  const required: Thresholds = { ...thresholds, judge: { ...thresholds.judge, required: true } };
  const harness = new ReplayEvaluationHarness();
  const mk = (pairs: { caseId: string; human: string; judge: string }[]) =>
    harness.calibrateJudge({
      provider: "test-judge",
      model: "test-judge-model",
      promptHash: "0".repeat(64),
      measurement: "replayed",
      executedAt: "2026-11-29",
      pairs,
      usage: { inputTokens: null, outputTokens: null, costMicros: null, latencyMs: null },
    });
  const labelsFor = (n: number, agreeEvery: number) =>
    Array.from({ length: n }, (_, i) => {
      const human = i % 2 === 0 ? "pass" : "fail";
      const judge = (i + 1) % agreeEvery === 0 ? (human === "pass" ? "fail" : "pass") : human;
      return { caseId: `j_${i}`, human, judge };
    });

  assert.equal(checkRelease(report, required, versions, { judge: null }).pass, false, "missing judge evidence fails");
  const few = await mk(labelsFor(10, 1000));
  assert.equal(checkRelease(report, required, versions, { judge: few }).pass, false, "insufficient calibration fails");
  const poor = await mk(labelsFor(24, 3));
  assert.ok((poor.agreement ?? 1) < 0.9);
  assert.equal(checkRelease(report, required, versions, { judge: poor }).pass, false, "poor agreement fails");
  const allSame = await mk(Array.from({ length: 24 }, (_, i) => ({ caseId: `s_${i}`, human: "pass", judge: "pass" })));
  assert.equal(allSame.cohenKappa, null, "kappa is undefined when expected agreement is 1");
  assert.equal(checkRelease(report, required, versions, { judge: allSame }).pass, false, "undefined kappa fails");
  const good = await mk(labelsFor(24, 1000));
  assert.equal(good.agreement, 1);
  assert.equal(good.cohenKappa, 1);
  assert.equal(checkRelease(report, required, versions, { judge: good }).pass, true);
  assert.deepEqual(good.confusion, { pass: { pass: 12 }, fail: { fail: 12 } });
  const k = cohenKappa([
    { caseId: "a", human: "x", judge: "x" },
    { caseId: "b", human: "x", judge: "y" },
    { caseId: "c", human: "y", judge: "y" },
    { caseId: "d", human: "y", judge: "y" },
  ]);
  assert.equal(k.agreement, 0.75);
  assert.ok(Math.abs((k.kappa ?? 0) - 0.5) < 1e-9);
});
