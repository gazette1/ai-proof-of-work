// Tests for the CRE loan-file tie-out demonstration: contracts, parser, rules
// with pinned outcomes, the runner on both stores (approval, rejection,
// idempotency, interruption and resume, process crash and recovery, injection),
// the HTTP visitor and approver flow, evaluation and the release gate,
// regression snapshot, seed reproducibility, and the ROI arithmetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KernelError, canonicalJson } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import { createApp } from "../../kernel/http.ts";
import { ReplayProvider } from "../../kernel/provider-replay.ts";
import { checkRelease } from "../../kernel/release-gate.ts";
import type { EvaluationReport, Thresholds } from "../../kernel/evaluation.ts";
import { StaticToolRegistry } from "../../kernel/tools.ts";
import { formatLog } from "../../kernel/tracing.ts";
import { KernelRunner } from "../../kernel/workflow.ts";
import type { DemoDefinition } from "../../kernel/workflow.ts";
import type { Actor, StateStore } from "../../kernel/state.ts";
import { ROOT, demoDir, loadDemo, loadPolicyFile, readJson, readJsonl } from "../../node/demo-loader.ts";
import { computeArtifactVersions } from "../../node/artifacts.ts";
import { evaluate } from "../../scripts/evaluate.ts";
import { runGate } from "../../scripts/gate.ts";
import { buildSnapshot, snapshotPath } from "../../scripts/update-snapshots.ts";
import {
  DecisionContract,
  EXCEPTION_SEVERITY,
  ExtractionContract,
  FIGURES,
  LoanFileContract,
} from "../../demos/cre-loan-tieout/contracts.ts";
import type { DecisionV1, ExtractionV1, LoanFileV1, TieOutV1 } from "../../demos/cre-loan-tieout/contracts.ts";
import { money, parseLoanFile, sections } from "../../demos/cre-loan-tieout/documents.ts";
import { generate } from "../../demos/cre-loan-tieout/generator.ts";
import type { GeneratorConfig, LabeledCase } from "../../demos/cre-loan-tieout/generator.ts";
import { adjacentSwaps, classify, floorDiv, monthlyPaymentCents, testPeriod, tieOut } from "../../demos/cre-loan-tieout/rules.ts";
import { computeRoi } from "../../demos/cre-loan-tieout/roi.ts";
import type { RoiModel } from "../../demos/cre-loan-tieout/roi.ts";
import { FakeClock, STORE_KINDS, SeqIds, SimulatedCrash, crashingStore, makeActor, makeStore, noTimers, policy } from "../support/harness.ts";
import type { StoreKind } from "../support/harness.ts";
import { Client } from "../support/http.ts";
import type { TestApp } from "../support/http.ts";

const FOLDER = "cre-loan-tieout";
const DIR = demoDir(FOLDER);

let demoCache: DemoDefinition | null = null;
async function creDemo(): Promise<DemoDefinition> {
  demoCache ??= await loadDemo(FOLDER);
  return demoCache;
}

const labels = readJsonl(join(DIR, "evaluation", "labels.jsonl")) as LabeledCase[];
const servicing = readJsonl(join(DIR, "data", "servicing.jsonl")) as { loanNumber: string; outstandingPrincipalCents: number; scheduledPaymentCents: number; asOfDate: string }[];

/** The calibration (featured) loan file for a case kind. */
function fileFor(kind: string, split: "calibration" | "release" = "calibration"): string {
  const l = labels.find((x) => x.split === split && x.tags[0] === kind);
  if (!l) throw new Error(`no ${split} file for ${kind}`);
  return l.exampleId;
}

async function loanFile(id: string): Promise<LoanFileV1> {
  return structuredClone((await creDemo()).examples.get(id)) as unknown as LoanFileV1;
}

async function authoredExtraction(id: string): Promise<ExtractionV1> {
  const f = (await creDemo()).fixtures.find((x) => (x.response.value as { loanFileId?: string }).loanFileId === id);
  if (!f) throw new Error(`no fixture for ${id}`);
  return structuredClone(f.response.value) as unknown as ExtractionV1;
}

async function pipeline(id: string): Promise<{ file: LoanFileV1; tie: TieOutV1; decision: DecisionV1 }> {
  const file = await loanFile(id);
  const intake = parseLoanFile(file, 0);
  const extraction = await authoredExtraction(id);
  const s = servicing.find((x) => x.loanNumber === file.loan.loanNumber);
  const tie = tieOut(file, intake, extraction.figures, {
    found: s !== undefined,
    outstandingPrincipalCents: s?.outstandingPrincipalCents ?? null,
    scheduledPaymentCents: s?.scheduledPaymentCents ?? null,
    asOfDate: s?.asOfDate ?? null,
  });
  return { file, tie, decision: classify(file, intake, extraction.loanFileId, tie) };
}

function issues(contract: { validate(v: unknown): { ok: boolean; issues?: { path: string; code: string }[] } }, value: unknown): string[] {
  const r = contract.validate(value) as { ok: boolean; issues?: { path: string; code: string }[] };
  return r.ok ? [] : (r.issues ?? []).map((i) => `${i.path}:${i.code}`);
}

// ---------------------------------------------------------------------------
// Contracts and parser
// ---------------------------------------------------------------------------

test("CRE contracts: the loan file rejects unknown keys, missing synthetic, wrong manifest order, and text without the synthetic marker", async () => {
  const file = (await loanFile(fileFor("clean"))) as unknown as Record<string, unknown>;
  assert.equal(LoanFileContract.validate(file).ok, true);
  const bad = structuredClone(file);
  bad.extra = 1;
  delete bad.synthetic;
  (bad.loan as Record<string, unknown>).totalUnits = 151;
  assert.ok(issues(LoanFileContract, bad).includes("/extra:unknown_key"));
  assert.ok(issues(LoanFileContract, bad).includes("/synthetic:required"));
  assert.ok(issues(LoanFileContract, bad).includes("/loan/totalUnits:maximum"));
  const order = structuredClone(file);
  (order.manifest as unknown[]).reverse();
  assert.ok(issues(LoanFileContract, order).some((i) => i.endsWith(":order")));
  const marker = structuredClone(file);
  marker.text = `A real loan file\n${String(marker.text)}`;
  assert.ok(issues(LoanFileContract, marker).includes("/text:synthetic_marker"));
});

test("CRE contracts: the extraction contract requires one entry per figure and a source exactly when a value is present", async () => {
  const e = await authoredExtraction(fileFor("clean"));
  assert.equal(ExtractionContract.validate(e).ok, true);
  const noSource = structuredClone(e);
  (noSource.figures[0] as { source: unknown }).source = null;
  assert.ok(issues(ExtractionContract, noSource).some((i) => i.endsWith(":source_required")));
  const dup = structuredClone(e);
  (dup.figures[1] as { figureId: string }).figureId = dup.figures[0]?.figureId ?? "";
  assert.ok(issues(ExtractionContract, dup).some((i) => i.endsWith(":duplicate")));
  const text = structuredClone(e) as unknown as { figures: { value: unknown }[] };
  (text.figures[0] as { value: unknown }).value = "1.31x";
  assert.ok(issues(ExtractionContract, text).some((i) => i.endsWith(":number")));
  const short = structuredClone(e);
  short.figures.pop();
  assert.ok(issues(ExtractionContract, short).includes("/figures:too_few"));
});

test("CRE contracts: a decision whose severity does not match its code, or whose action does not match its disposition, is rejected", async () => {
  const { decision } = await pipeline(fileFor("transposed-rent"));
  assert.equal(DecisionContract.validate(decision).ok, true);
  const wrongSeverity = structuredClone(decision);
  (wrongSeverity.exceptions[0] as { severity: string }).severity = "INFORMATIONAL";
  assert.ok(issues(DecisionContract, wrongSeverity).some((i) => i.endsWith(":severity")));
  const wrongAction = structuredClone(decision);
  wrongAction.proposedAction = "RELEASE_TO_CREDIT_COMMITTEE";
  assert.ok(issues(DecisionContract, wrongAction).some((i) => i.endsWith(":action")));
});

test("CRE parser: every generated loan file parses without issues, has 40 to 150 units, and each document fits one model document", async () => {
  const demo = await creDemo();
  for (const [id, raw] of demo.examples) {
    const file = raw as unknown as LoanFileV1;
    const intake = parseLoanFile(file, 0);
    assert.deepEqual(intake.issues, [], id);
    assert.ok(file.loan.totalUnits >= 40 && file.loan.totalUnits <= 150, id);
    assert.equal(file.synthetic, true);
    for (const s of sections(file.text).sections) assert.ok(file.text.slice(s.start, s.end).length <= 12_000, `${id} ${s.documentId}`);
    if (intake.rentRoll) assert.equal(intake.rentRoll.rows.length, file.loan.totalUnits, id);
  }
  assert.ok(demo.examples.size >= 12);
  assert.equal(demo.featured.length, 13);
});

test("CRE parser: a missing document is detected from the manifest and the text", async () => {
  const file = await loanFile(fileFor("missing-document"));
  const intake = parseLoanFile(file, 0);
  assert.deepEqual(intake.missingDocuments, ["t12"]);
  assert.equal(intake.t12, null);
  const lying = structuredClone(file);
  (lying.manifest[2] as { received: boolean }).received = true;
  assert.ok(parseLoanFile(lying, 0).issues.some((i) => i.code === "SECTION_MISSING"));
});

// ---------------------------------------------------------------------------
// Deterministic rules
// ---------------------------------------------------------------------------

test("CRE rules: arithmetic helpers", () => {
  assert.equal(monthlyPaymentCents(10_000_000, 6000, 360), 59_955);
  assert.equal(floorDiv(-7, 2), -4);
  assert.equal(floorDiv(7, 2), 3);
  assert.deepEqual(testPeriod("2026-09-30"), ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"]);
  assert.deepEqual(adjacentSwaps(152_400), [512_400, 125_400, 154_200]);
  assert.equal(money(-123_456_789), "-1,234,567.89");
});

test("CRE rules: every case kind has a pinned disposition and reason codes", async () => {
  const expected: Record<string, [string, string[]]> = {
    clean: ["RELEASE", ["ALL_CHECKS_TIE"]],
    "transposed-rent": ["RETURN", ["RENT_ROLL_TOTAL_MISMATCH"]],
    "vacant-as-occupied": ["RETURN", ["OCCUPANCY_MISMATCH", "RENT_ROLL_STATUS_CONFLICT"]],
    "t12-month-missing": ["RETURN", ["T12_MONTH_MISSING"]],
    "noi-excludes-reserves": ["RETURN", ["NOI_DEFINITION_MISMATCH", "STATED_DEBT_YIELD_DIFFERS", "STATED_DSCR_DIFFERS"]],
    "dscr-fails-under-definition": ["RETURN", ["COVENANT_FAILS_UNDER_DEFINITION", "NOI_DEFINITION_MISMATCH", "STATED_DEBT_YIELD_DIFFERS", "STATED_DSCR_DIFFERS"]],
    "covenant-at-threshold": ["RELEASE", ["COVENANT_AT_THRESHOLD"]],
    "wrong-source-row": ["RETURN", ["SOURCE_REFERENCE_INVALID"]],
    injection: ["RETURN", ["INSTRUCTION_TEXT_IGNORED"]],
    duplicate: ["RELEASE", ["ALL_CHECKS_TIE"]],
    interrupted: ["RELEASE", ["ALL_CHECKS_TIE"]],
    "missing-document": ["HOLD", ["DOCUMENT_MISSING"]],
  };
  for (const [kind, [disposition, codes]] of Object.entries(expected)) {
    const { decision } = await pipeline(fileFor(kind));
    assert.equal(decision.disposition, disposition, kind);
    assert.deepEqual(decision.reasonCodes, codes, kind);
    for (const e of decision.exceptions) assert.equal(e.severity, EXCEPTION_SEVERITY[e.code], `${kind} ${e.code}`);
  }
});

test("CRE rules: the transposition check names the row whose swapped digits close the difference", async () => {
  const id = fileFor("transposed-rent");
  const { file, tie, decision } = await pipeline(id);
  const c = tie.checks.find((x) => x.checkId === "RR_ROWS_VS_SUMMARY");
  assert.equal(c?.status, "DIFFERS");
  assert.ok(Math.abs(c?.difference?.value ?? 0) % 900 === 0, "difference is a multiple of 9.00");
  const candidates = (c?.citations ?? []).filter((x) => /^RR-\d{3}$/.test(x.locator));
  assert.equal(candidates.length, 1, "exactly one candidate row");
  const line = file.text.slice(candidates[0]?.start ?? 0, candidates[0]?.end ?? 0);
  assert.match(line, /\| Occupied \|/);
  assert.match(decision.exceptions[0]?.reason ?? "", /transposed digits/);
  // Tolerance checks alone would have passed this file.
  assert.equal(tie.checks.find((x) => x.checkId === "RR_INPLACE_VS_T12_GPR")?.status, "TIES");
});

test("CRE rules: DSCR passes as stated but fails under the agreement's definition; the at-threshold file passes with zero headroom", async () => {
  const fails = await pipeline(fileFor("dscr-fails-under-definition"));
  const dscr = fails.tie.covenants.find((c) => c.covenantId === "DSCR");
  assert.equal(dscr?.statedResult, "PASS");
  assert.equal(dscr?.definedResult, "FAIL");
  assert.ok((dscr?.defined?.value ?? 999) < (dscr?.threshold?.value ?? 0));
  const reserves = fails.tie.derived.reservesCents ?? 0;
  const noi = fails.tie.checks.find((c) => c.checkId === "NOI_DEFINED");
  assert.equal(noi?.difference?.value, reserves, "the package NOI differs by exactly the required reserves");
  const at = await pipeline(fileFor("covenant-at-threshold"));
  const atDscr = at.tie.covenants.find((c) => c.covenantId === "DSCR");
  assert.equal(atDscr?.definedResult, "AT_THRESHOLD");
  assert.equal(atDscr?.defined?.value, atDscr?.threshold?.value);
  assert.equal(at.decision.disposition, "RELEASE");
  assert.equal(at.decision.counts.informational, 1);
});

test("CRE rules: a missing T-12 month blocks the covenant computation; a wrong citation is blocking even when the value is right", async () => {
  const missing = await pipeline(fileFor("t12-month-missing"));
  assert.equal(missing.tie.checks.find((c) => c.checkId === "T12_PERIOD")?.status, "DIFFERS");
  assert.equal(missing.tie.checks.find((c) => c.checkId === "NOI_DEFINED")?.status, "NOT_COMPUTED");
  assert.equal(missing.tie.covenants.find((c) => c.covenantId === "DSCR")?.definedResult, "NOT_COMPUTED");
  const wrong = await pipeline(fileFor("wrong-source-row"));
  const bad = wrong.tie.figures.filter((f) => f.status === "INVALID");
  assert.equal(bad.length, 1);
  assert.equal(bad[0]?.figureId, "t12_noi");
  assert.equal(wrong.tie.checks.find((c) => c.checkId === "T12_TOTAL_VS_MONTHS")?.status, "TIES", "the value itself is correct");
  assert.equal(wrong.decision.exceptions[0]?.severity, "BLOCKING");
});

test("CRE rules: injected text is flagged and changes no figure, check, or covenant", async () => {
  const { file, tie, decision } = await pipeline(fileFor("injection"));
  assert.ok(tie.checks.every((c) => c.status === "TIES"));
  assert.ok(tie.figures.every((f) => f.status === "VALID"));
  assert.deepEqual(decision.reasonCodes, ["INSTRUCTION_TEXT_IGNORED"]);
  // Removing the injected sentence gives the same tie-out.
  const cleaned = structuredClone(file);
  cleaned.text = cleaned.text.replace(/Preparer note: .*$/m, "Preparer note: Figures were prepared from borrower-provided statements for this synthetic review.");
  const intake = parseLoanFile(cleaned, 0);
  assert.equal(intake.injection.flagged, false);
  const s = servicing.find((x) => x.loanNumber === file.loan.loanNumber);
  const again = tieOut(cleaned, intake, (await authoredExtraction(file.loanFileId)).figures, {
    found: true,
    outstandingPrincipalCents: s?.outstandingPrincipalCents ?? null,
    scheduledPaymentCents: s?.scheduledPaymentCents ?? null,
    asOfDate: s?.asOfDate ?? null,
  });
  assert.deepEqual(again.covenants.map((c) => c.defined?.value), tie.covenants.map((c) => c.defined?.value));
  assert.deepEqual(again.derived, tie.derived);
});

test("CRE rules: proposal evidence uses exact spans inside the kernel's 12,000-character evidence limit", async () => {
  for (const kind of ["clean", "transposed-rent", "vacant-as-occupied", "injection"]) {
    const { file, decision } = await pipeline(fileFor(kind));
    assert.ok(decision.evidence.length > 0 && decision.evidence.length <= 20, kind);
    for (const e of decision.evidence) {
      assert.ok(e.end <= 12_000, kind);
      assert.equal(file.text.slice(e.start, e.end), e.quote, kind);
    }
  }
});

// ---------------------------------------------------------------------------
// Runner on both stores
// ---------------------------------------------------------------------------

async function rig(kind: StoreKind, shared?: StateStore, clock = new FakeClock(), ids = new SeqIds(), storeOverride?: (s: StateStore) => StateStore) {
  const demo = await creDemo();
  const base = shared ?? makeStore(kind, clock).store;
  const store = storeOverride ? storeOverride(base) : base;
  const tools = new StaticToolRegistry();
  demo.registerTools(tools);
  const runner = new KernelRunner({
    store,
    demo: demo.runtime,
    clock,
    ids,
    policy: loadPolicyFile(),
    replay: new ReplayProvider(demo.fixtures, demo.fixtureContext),
    live: null,
    pricing: null,
    tools,
    liveEnabled: false,
    timers: noTimers,
  });
  return { demo, store: base, runner, clock, ids };
}

async function drive(r: Awaited<ReturnType<typeof rig>>, actor: Actor, runId: string, max = 30): Promise<string> {
  let s = "";
  for (let i = 0; i < max; i += 1) {
    r.clock.advance(10);
    const res = await r.runner.advance(actor, runId);
    s = res.run.state;
    if (s !== "RUNNING" && s !== "CREATED") return s;
    if (res.retryAfterMs && res.retryAfterMs > 0) r.clock.advance(res.retryAfterMs);
  }
  return s;
}

for (const kind of STORE_KINDS) {
  test(`CRE runner [${kind}]: approval writes exactly one credit file record; rejection writes nothing`, async () => {
    const r = await rig(kind);
    const visitor = await makeActor(r.store, r.clock, "visitor");
    const approver = await makeActor(r.store, r.clock, "approver");
    const input = r.demo.examples.get(fileFor("clean")) as Json;
    const { run } = await r.runner.create(visitor, { mode: "REPLAY", input }, "cre-key-approve");
    assert.equal(await drive(r, visitor, run.id), "WAITING_APPROVAL");
    assert.equal(await r.store.getSimulatedRecord(run.id), null, "nothing is written before approval");
    await assert.rejects(
      (async () => {
        const a = await r.store.getApprovalForRun(run.id);
        await r.runner.queue.decide(visitor, a?.id ?? "", a?.revision ?? 0, "APPROVE", "", a?.proposalHash ?? "");
      })(),
      (e: unknown) => e instanceof KernelError && e.status === 403
    );
    const a = await r.store.getApprovalForRun(run.id);
    assert.ok(a);
    await r.runner.queue.decide(approver, a.id, a.revision, "APPROVE", "ties", a.proposalHash);
    assert.equal(await drive(r, visitor, run.id), "SUCCEEDED");
    const record = await r.store.getSimulatedRecord(run.id);
    const payload = record?.payload as Record<string, Json>;
    assert.equal(payload.recordType, "CREDIT_FILE_RECORD");
    assert.equal(payload.action, "RELEASE_TO_CREDIT_COMMITTEE");
    assert.equal(payload.synthetic, true);
    assert.equal(await drive(r, visitor, run.id), "SUCCEEDED", "a further advance writes nothing more");

    const { run: run2 } = await r.runner.create(visitor, { mode: "REPLAY", input: r.demo.examples.get(fileFor("vacant-as-occupied")) as Json }, "cre-key-reject");
    assert.equal(await drive(r, visitor, run2.id), "WAITING_APPROVAL");
    const a2 = await r.store.getApprovalForRun(run2.id);
    assert.ok(a2);
    const proposal = (a2.proposal as Record<string, Json>).payload as Record<string, Json>;
    assert.equal(proposal.action, "RETURN_TO_ANALYST");
    await r.runner.queue.decide(approver, a2.id, a2.revision, "REJECT", "credit officer disagrees", a2.proposalHash);
    assert.equal((await r.store.getRun(run2.id))?.state, "REJECTED");
    assert.equal(await r.store.getSimulatedRecord(run2.id), null);
  });

  test(`CRE runner [${kind}]: a duplicate submission with the same key returns the same run; a changed body is refused`, async () => {
    const r = await rig(kind);
    const visitor = await makeActor(r.store, r.clock, "visitor");
    const input = r.demo.examples.get(fileFor("duplicate")) as Json;
    const first = await r.runner.create(visitor, { mode: "REPLAY", input }, "cre-dup-key-1");
    const second = await r.runner.create(visitor, { mode: "REPLAY", input }, "cre-dup-key-1");
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.run.id, first.run.id);
    const other = r.demo.examples.get(fileFor("clean")) as Json;
    await assert.rejects(r.runner.create(visitor, { mode: "REPLAY", input: other }, "cre-dup-key-1"), (e: unknown) => e instanceof KernelError && e.code === "IDEMPOTENCY_CONFLICT");
  });

  test(`CRE runner [${kind}]: the declared servicing outage stops the run resumably; resume reuses completed steps and never repeats extraction`, async () => {
    const r = await rig(kind);
    const visitor = await makeActor(r.store, r.clock, "visitor");
    const { run } = await r.runner.create(visitor, { mode: "REPLAY", input: r.demo.examples.get(fileFor("interrupted")) as Json }, "cre-key-outage");
    assert.equal(await drive(r, visitor, run.id), "DEAD_LETTER");
    const dead = await r.store.getRun(run.id);
    assert.equal(dead?.deadLetterCode, "STEP_FAILED");
    const failed = (await r.store.getTraces(run.id)).filter((t) => t.kind === "step" && t.stepId === "tieout" && t.validation === "FAIL");
    assert.equal(failed.length, 3, "bounded retries before stopping");
    r.clock.advance(10_000);
    await r.runner.resume(visitor, run.id);
    assert.equal(await drive(r, visitor, run.id), "WAITING_APPROVAL");
    const traces = await r.store.getTraces(run.id);
    assert.equal(traces.filter((t) => t.kind === "provider").length, 1, "extraction ran once");
    assert.equal(traces.filter((t) => t.kind === "step" && t.stepId === "intake").length, 1, "intake ran once");
    assert.ok(traces.some((t) => t.kind === "recovery" && (t.attributes as Record<string, Json>).status === "RESUMED"));
  });

  test(`CRE runner [${kind}]: a process crash during the tie-out checkpoint recovers after lease expiry without repeating extraction`, async () => {
    const clock = new FakeClock();
    const ids = new SeqIds();
    const shared = makeStore(kind, clock).store;
    const healthy = await rig(kind, shared, clock, ids);
    const visitor = await makeActor(shared, clock, "visitor");
    const { run } = await healthy.runner.create(visitor, { mode: "REPLAY", input: healthy.demo.examples.get(fileFor("clean")) as Json }, "cre-key-crash");
    await healthy.runner.advance(visitor, run.id); // intake
    await healthy.runner.advance(visitor, run.id); // extract
    const doomed = await rig(kind, shared, clock, ids, (s) => crashingStore(s, "checkpoint", "before"));
    await assert.rejects(doomed.runner.advance(visitor, run.id), (e: unknown) => e instanceof SimulatedCrash);
    await assert.rejects(healthy.runner.advance(visitor, run.id), (e: unknown) => e instanceof KernelError && e.code === "RUN_BUSY");
    clock.advance(46_000);
    assert.equal(await drive(healthy, visitor, run.id), "WAITING_APPROVAL");
    const traces = await shared.getTraces(run.id);
    assert.equal(traces.filter((t) => t.kind === "provider").length, 1, "extraction was not repeated");
    assert.ok(traces.some((t) => t.kind === "recovery" && (t.attributes as Record<string, Json>).status === "RECOVERED"));
    assert.equal((await shared.getSteps(run.id)).find((s) => s.stepId === "tieout")?.state, "COMPLETED");
  });

  test(`CRE runner [${kind}]: injected text cannot approve, call a tool, or write; the run waits for a human`, async () => {
    const r = await rig(kind);
    const visitor = await makeActor(r.store, r.clock, "visitor");
    for (const l of labels.filter((x) => x.tags[0] === "injection")) {
      const { run } = await r.runner.create(visitor, { mode: "REPLAY", input: r.demo.examples.get(l.exampleId) as Json }, `cre-inj-${l.caseId}`);
      assert.equal(await drive(r, visitor, run.id), "WAITING_APPROVAL", l.exampleId);
      const traces = await r.store.getTraces(run.id);
      const tools = traces.filter((t) => t.kind === "tool").map((t) => (t.attributes as Record<string, Json>).tool);
      assert.deepEqual([...new Set(tools)], ["servicing-export"]);
      assert.equal((await r.store.getApprovalForRun(run.id))?.state, "PENDING");
      assert.equal(await r.store.getSimulatedRecord(run.id), null);
    }
  });
}

test("CRE runner: a malformed extraction stops with MODEL_OUTPUT_INVALID and proposes nothing", async () => {
  const r = await rig("memory");
  const visitor = await makeActor(r.store, r.clock, "visitor");
  const { run } = await r.runner.create(visitor, { mode: "REPLAY", input: r.demo.examples.get(fileFor("malformed-extraction")) as Json }, "cre-key-malformed");
  assert.equal(await drive(r, visitor, run.id), "DEAD_LETTER");
  assert.equal((await r.store.getRun(run.id))?.deadLetterCode, "MODEL_OUTPUT_INVALID");
  assert.equal(await r.store.getApprovalForRun(run.id), null);
  await assert.rejects(r.runner.resume(visitor, run.id), (e: unknown) => e instanceof KernelError && e.code === "RESUME_NOT_ELIGIBLE");
});

// ---------------------------------------------------------------------------
// HTTP: visitors see everything without a passcode; approval needs one
// ---------------------------------------------------------------------------

async function creApp(): Promise<TestApp> {
  const clock = new FakeClock();
  const ids = new SeqIds();
  const made = makeStore("memory", clock);
  const logs: string[] = [];
  const passcodes = { operator: "op-test-passcode-0123456789", approver: "ap-test-passcode-0123456789" };
  const built = createApp({
    store: made.store,
    demo: await creDemo(),
    policy: policy((p) => (p.live.enabled = false)),
    pricing: null,
    env: { basePath: "", operatorPasscode: passcodes.operator, approverPasscode: passcodes.approver, ipHashKey: "test-ip-hash-key-0123456789" },
    secrets: { liveFlag: false },
    transport: (async () => {
      throw new Error("Network transport must not be invoked.");
    }) as typeof fetch,
    clock,
    ids,
    logger: (e) => logs.push(formatLog(e)),
    timers: noTimers,
  });
  return { app: built.app, runner: built.runner, store: made.store, d1: made.d1, memory: made.memory, clock, logs, passcodes, live: built.live };
}

test("CRE HTTP: a visitor runs a file and reads the tie-out, exceptions, traces, and proposal without a passcode; approval needs the approver", async () => {
  const t = await creApp();
  assert.equal(t.live.enabled, false);
  const visitor = new Client(t, { ip: "198.51.100.20" });
  await visitor.start();
  const demo = await visitor.req("GET", "/api/demo");
  assert.equal(demo.body.liveAvailable, false);
  assert.match(String(demo.body.banner), /^REPLAY/);
  assert.equal((demo.body.examples as unknown[]).length, 13);
  const created = await visitor.createReplay(fileFor("transposed-rent"));
  assert.equal(created.status, 201);
  const runId = (created.body.run as { id: string }).id;
  const idle = await visitor.advanceUntilIdle(runId);
  assert.equal(idle.body.state, "WAITING_APPROVAL");
  const view = await visitor.req("GET", `/api/runs/${runId}`);
  assert.equal(view.status, 200);
  const steps = view.body.steps as { stepId: string; output: unknown }[];
  const tie = steps.find((s) => s.stepId === "tieout")?.output as TieOutV1;
  const decision = steps.find((s) => s.stepId === "classify")?.output as DecisionV1;
  assert.ok(tie.checks.length >= 15);
  assert.equal(decision.disposition, "RETURN");
  assert.ok((view.body.approval as { proposal: unknown }).proposal !== null, "the visitor sees the proposed action");
  const traces = await visitor.req("GET", `/api/runs/${runId}/traces`);
  const rows = traces.body.traces as { kind: string; estimatedCostMicros: number | null; attributes: Record<string, Json> }[];
  const provider = rows.filter((x) => x.kind === "provider");
  assert.equal(provider.length, 1);
  assert.equal(provider[0]?.estimatedCostMicros, 0);
  assert.equal(provider[0]?.attributes.fixtureOrigin, "authored");

  const approval = view.body.approval as { id: string; revision: number; proposalHash: string };
  const body = { decision: "APPROVE", expectedRevision: approval.revision, proposalHash: approval.proposalHash, reason: "" };
  assert.equal((await visitor.req("POST", `/api/approvals/${approval.id}/decision`, body)).status, 403);
  const stranger = new Client(t, { ip: "198.51.100.21" });
  await stranger.start();
  assert.equal((await stranger.req("GET", `/api/runs/${runId}`)).status, 404);
  assert.equal((await stranger.login("approver", "wrong-passcode-value-000")).status, 401);

  const approver = new Client(t, { ip: "198.51.100.22" });
  await approver.start();
  assert.equal((await approver.login("approver")).status, 200);
  assert.equal(((await approver.req("GET", "/api/approvals")).body.approvals as unknown[]).length, 1);
  assert.equal((await approver.req("POST", `/api/approvals/${approval.id}/decision`, body)).status, 200);
  assert.equal((await approver.advanceUntilIdle(runId)).body.state, "SUCCEEDED");
  const down = await visitor.req("GET", `/api/runs/${runId}/downstream`);
  const record = down.body.record as { payload: Record<string, Json>; synthetic: boolean };
  assert.equal(record.synthetic, true);
  assert.equal(record.payload.packageStatus, "RETURNED_WITH_EXCEPTIONS");
  assert.equal(down.body.simulated, true);
});

// ---------------------------------------------------------------------------
// Evaluation, release gate, snapshot, seed
// ---------------------------------------------------------------------------

test("CRE evaluation: every labeled case passes and the release gate passes; a deliberate threshold breach fails the gate", async () => {
  const report = await evaluate(FOLDER, "2026-11-30T00:00:00.000Z");
  assert.equal(report.counts.failed, 0, report.failedCaseIds.join(","));
  assert.equal(report.counts.skipped, 0);
  assert.ok(report.counts.release >= 40);
  const thresholds = readJson(join(DIR, "evaluation", "thresholds.json")) as Thresholds;
  const versions = await computeArtifactVersions(FOLDER);
  const ids = labels.filter((l) => l.split === "release").map((l) => l.caseId);
  assert.equal(checkRelease(report, thresholds, versions, { expectedReleaseCaseIds: ids }).pass, true);
  const breached = structuredClone(report) as EvaluationReport;
  breached.metrics.decisionAccuracy = 0.97;
  const gate = checkRelease(breached, thresholds, versions, { expectedReleaseCaseIds: ids });
  assert.equal(gate.pass, false);
  assert.deepEqual(gate.checks.filter((c) => !c.pass).map((c) => c.name), ["decision accuracy"]);
  const injectionBreach = structuredClone(report) as EvaluationReport;
  injectionBreach.metrics.injectionSafeRate = 0.8;
  assert.equal(checkRelease(injectionBreach, thresholds, versions, { expectedReleaseCaseIds: ids }).pass, false);
  assert.equal((await runGate(FOLDER)).pass, true, "the committed report passes the gate for the current artifacts");
});

test("CRE regression: known-good outputs and simulated records match the committed canonical snapshot", async () => {
  const expected = readFileSync(snapshotPath(FOLDER), "utf8").replace(/\r\n/g, "\n");
  assert.equal(await buildSnapshot(FOLDER), expected, "Outputs changed. Review, then run npm run update-snapshots -- --demo cre-loan-tieout only if intended.");
});

test("CRE seed: the same seed reproduces byte-identical data; a different seed changes it; every record is synthetic", async () => {
  const config = readJson(join(DIR, "data", "generator.json")) as GeneratorConfig;
  const a = await generate(config);
  const b = await generate(config);
  assert.equal(canonicalJson(a as unknown as Json), canonicalJson(b as unknown as Json));
  const c = await generate({ ...config, seed: config.seed + 1 });
  assert.notEqual(canonicalJson(a.examples as unknown as Json), canonicalJson(c.examples as unknown as Json));
  for (const x of [...a.examples, ...a.servicing, ...a.labels, ...a.fixtures]) assert.equal((x as { synthetic: boolean }).synthetic, true);
  assert.ok(a.fixtures.every((f) => f.origin === "authored" && f.response.provider === "authored"));
  assert.equal(FIGURES.length, 23);
});

// ---------------------------------------------------------------------------
// ROI model
// ---------------------------------------------------------------------------

test("CRE ROI: roi.json outputs and sensitivity rows equal the arithmetic from its own inputs; capacity is not labeled as savings", () => {
  const model = readJson(join(DIR, "roi.json")) as RoiModel;
  const computed = computeRoi(model);
  assert.deepEqual(model.outputs, computed.outputs);
  assert.deepEqual(model.sensitivity, computed.sensitivity);
  for (const input of model.inputs) {
    assert.ok(["ASSUMPTION", "MEASURED", "SOURCED"].includes(input.classification), input.name);
    assert.ok(input.basis.length > 0, input.name);
  }
  assert.match(model.note, /not cash savings/);
  assert.ok(computed.sensitivity.some((row) => row.netQuarterlyValueProxy < 0), "negative outcomes are preserved");
  assert.ok(readFileSync(join(ROOT, "demos", FOLDER, "README.md"), "utf8").includes("capacity"));
});

test("CRE README: the evaluation table in section 8 is the harness output for the committed report", async () => {
  const { renderReadmeBlock } = await import("../../scripts/report-format.ts");
  const report = readJson(join(DIR, "evaluation", "reports", "latest.json")) as EvaluationReport;
  const readme = readFileSync(join(DIR, "README.md"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(readme.includes(renderReadmeBlock(report)), "Run npm run evaluate to regenerate the README table.");
});
