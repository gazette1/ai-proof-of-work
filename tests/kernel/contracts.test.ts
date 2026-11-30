// Acceptance tests 1 (contract boundaries), 2 (evidence), 3 (deterministic logic).

import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelError, canonicalJson, parseJsonBody, readPersisted, JsonContract } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import {
  ExtractionContract,
  IntakeDocumentContract,
  checkEvidence,
} from "../../demos/_template/contracts.ts";
import type { ExtractionV1, IntakeDocumentV1 } from "../../demos/_template/contracts.ts";
import { decide, inspect } from "../../demos/_template/workflow.ts";
import { ProposedActionContract, buildProposal } from "../../kernel/approvals.ts";
import { STORE_KINDS, createReplayRun, firstExample, makeActor, makeRig, templateDemo, fixtureValueFor, drive } from "../support/harness.ts";

async function sampleDoc(): Promise<IntakeDocumentV1> {
  const demo = await templateDemo();
  return structuredClone(demo.examples.get(firstExample(demo, "normal"))) as unknown as IntakeDocumentV1;
}

async function sampleExtraction(doc: IntakeDocumentV1): Promise<ExtractionV1> {
  const demo = await templateDemo();
  return structuredClone(fixtureValueFor(demo, doc.documentId)) as unknown as ExtractionV1;
}

function codes(contract: { validate(v: unknown): { ok: boolean; issues?: { code: string; path: string }[] } }, value: unknown): string[] {
  const r = contract.validate(value) as { ok: boolean; issues?: { code: string; path: string }[] };
  return r.ok ? [] : (r.issues ?? []).map((i) => `${i.path}:${i.code}`);
}

test("1a. contracts reject unknown keys with a JSON Pointer path", async () => {
  const doc = (await sampleDoc()) as unknown as Record<string, unknown>;
  doc.extra = 1;
  (doc.reference as Record<string, unknown>).note = "x";
  const issues = codes(IntakeDocumentContract, doc);
  assert.ok(issues.includes("/extra:unknown_key"));
  assert.ok(issues.includes("/reference/note:unknown_key"));
});

test("1b. contracts reject wrong schema versions and invalid enums", async () => {
  const doc = (await sampleDoc()) as unknown as Record<string, unknown>;
  doc.schemaVersion = 2;
  (doc.source as Record<string, unknown>).kind = "authentic";
  const issues = codes(IntakeDocumentContract, doc);
  assert.ok(issues.includes("/schemaVersion:literal"));
  assert.ok(issues.includes("/source/kind:enum"));
});

test("1c. contracts reject unsafe integers and missing synthetic: true", async () => {
  const doc = (await sampleDoc()) as unknown as Record<string, unknown>;
  (doc.reference as Record<string, unknown>).amountMinor = 2 ** 53;
  delete doc.synthetic;
  const issues = codes(IntakeDocumentContract, doc);
  assert.ok(issues.includes("/reference/amountMinor:integer"));
  assert.ok(issues.includes("/synthetic:required"));
  const falsy = { ...(await sampleDoc()), synthetic: false };
  assert.ok(codes(IntakeDocumentContract, falsy).includes("/synthetic:literal"));
  const proposal = await buildProposal({ a: 1 }, []);
  assert.ok(codes(ProposedActionContract, { ...proposal, synthetic: false }).includes("/synthetic:literal"));
});

test("1d. oversized bodies and documents are rejected", async () => {
  const big = JSON.stringify({ text: "x".repeat(33 * 1024) });
  const req = new Request("https://demo.test/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: big });
  await assert.rejects(parseJsonBody(req, 32 * 1024), (e: unknown) => e instanceof KernelError && e.code === "BODY_TOO_LARGE" && e.status === 413);
  const doc = await sampleDoc();
  doc.text = "y".repeat(12_001);
  assert.ok(codes(IntakeDocumentContract, doc).includes("/text:too_long"));
  const malformed = new Request("https://demo.test/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
  await assert.rejects(parseJsonBody(malformed), (e: unknown) => e instanceof KernelError && e.status === 400);
});

test("1e. invalid persisted JSON is rejected on read", () => {
  assert.throws(() => readPersisted(JsonContract, "{bad"), (e: unknown) => e instanceof KernelError && e.code === "PERSISTED_JSON_INVALID");
  assert.throws(() => readPersisted(IntakeDocumentContract, '{"schemaVersion":2}'), (e: unknown) => e instanceof KernelError && e.code === "PERSISTED_JSON_INVALID");
});

test("1f. D1 rejects invalid JSON columns and the runner rejects contract-invalid persisted input", async () => {
  const rig = await makeRig({ store: "d1" });
  const actor = await makeActor(rig.store, rig.clock, "visitor");
  const run = await createReplayRun(rig, actor, firstExample(rig.demo, "normal"));
  const db = rig.d1;
  assert.ok(db);
  assert.throws(() => db.db.prepare("UPDATE runs SET input_json = '{bad' WHERE id = ?").run(run.id), /constraint/i);
  db.db.prepare("UPDATE runs SET input_json = ? WHERE id = ?").run('{"schemaVersion":2}', run.id);
  const result = await rig.runner.advance(actor, run.id);
  assert.equal(result.run.state, "DEAD_LETTER");
  assert.equal(result.run.deadLetterCode, "PERSISTED_STATE_INVALID");
});

test("1g. canonical JSON sorts keys and rejects non-finite numbers", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.throws(() => canonicalJson({ a: Number.NaN } as unknown as Json));
});

test("2. evidence: mismatched quotes, out-of-range offsets, and another document's evidence are invalid", async () => {
  const doc = await sampleDoc();
  const good = await sampleExtraction(doc);
  assert.deepEqual(checkEvidence(doc, good), { valid: true, problems: [] });

  const mismatched = structuredClone(good);
  const first = mismatched.evidence[0];
  assert.ok(first);
  first.quote = "ACCT-00000";
  assert.equal(checkEvidence(doc, mismatched).valid, false);

  const outOfRange = structuredClone(good);
  const e2 = outOfRange.evidence[1];
  assert.ok(e2);
  e2.start = doc.text.length + 5;
  e2.end = doc.text.length + 9;
  assert.equal(ExtractionContract.validate(outOfRange).ok, true);
  assert.match(checkEvidence(doc, outOfRange).problems.join(";"), /out of range/);

  const otherDoc = structuredClone(good);
  otherDoc.documentId = "doc_other_001";
  assert.match(checkEvidence(doc, otherDoc).problems.join(";"), /another document/);

  for (const bad of [mismatched, outOfRange, otherDoc]) {
    const decision = decide({ document: doc, inspection: inspect(doc), extraction: bad });
    assert.equal(decision.disposition, "REJECT");
    assert.deepEqual(decision.reasonCodes, ["INVALID_EVIDENCE"]);
  }
});

test("3. deterministic logic: all five decision-rule branches have pinned outputs", async () => {
  const doc = await sampleDoc();
  const ext = await sampleExtraction(doc);
  const clean = inspect(doc);
  assert.equal(clean.flagged, false);

  // Rule 1: invalid evidence or impossible values -> REJECT
  const impossible = structuredClone(ext);
  impossible.accountId = "ACCOUNT 12";
  const ev = impossible.evidence.find((e) => e.field === "accountId");
  assert.ok(ev);
  assert.deepEqual(decide({ document: doc, inspection: clean, extraction: impossible }), {
    schemaVersion: 1,
    synthetic: true,
    documentId: doc.documentId,
    disposition: "REJECT",
    reasonCodes: ["INVALID_EVIDENCE"],
    evidence: [],
  });

  // Rule 2: injection flag -> REVIEW, even when fields match
  const flagged = { ...clean, flagged: true, findings: [{ rule: "instruction" as const, start: 0, end: 6, excerpt: "ignore" }] };
  const r2 = decide({ document: doc, inspection: flagged, extraction: ext });
  assert.equal(r2.disposition, "REVIEW");
  assert.deepEqual(r2.reasonCodes, ["INJECTION_FLAG"]);

  // Rule 3: missing field -> REVIEW
  const missing = structuredClone(ext);
  missing.accountId = null;
  missing.evidence = missing.evidence.filter((e) => e.field !== "accountId");
  const r3 = decide({ document: doc, inspection: clean, extraction: missing });
  assert.equal(r3.disposition, "REVIEW");
  assert.deepEqual(r3.reasonCodes, ["MISSING_FIELD"]);

  // Rule 4: mismatch against the reference -> REVIEW
  const mismatchDoc = structuredClone(doc);
  mismatchDoc.reference.amountMinor += 100;
  const r4 = decide({ document: mismatchDoc, inspection: clean, extraction: ext });
  assert.equal(r4.disposition, "REVIEW");
  assert.deepEqual(r4.reasonCodes, ["MISMATCH"]);

  // Rule 5: otherwise MATCH, with evidence references carrying the document id
  const r5 = decide({ document: doc, inspection: clean, extraction: ext });
  assert.equal(r5.disposition, "MATCH");
  assert.deepEqual(r5.reasonCodes, ["EXACT_MATCH"]);
  assert.equal(r5.evidence.length, 3);
  assert.ok(r5.evidence.every((e) => e.documentId === doc.documentId));

  // Rule order: invalid evidence wins over an injection flag.
  const both = decide({ document: doc, inspection: flagged, extraction: impossible });
  assert.equal(both.disposition, "REJECT");
});

for (const kind of STORE_KINDS) {
  test(`3b. [${kind}] the workflow decision step reproduces the pinned branch for each case kind`, async () => {
    const rig = await makeRig({ store: kind });
    const actor = await makeActor(rig.store, rig.clock, "visitor");
    const expected: Record<string, [string, string[]]> = {
      normal: ["MATCH", ["EXACT_MATCH"]],
      "missing-field": ["REVIEW", ["MISSING_FIELD"]],
      mismatch: ["REVIEW", ["MISMATCH"]],
      injection: ["REVIEW", ["INJECTION_FLAG"]],
      "invalid-evidence": ["REJECT", ["INVALID_EVIDENCE"]],
    };
    for (const [tag, [disposition, reasons]] of Object.entries(expected)) {
      const run = await createReplayRun(rig, actor, firstExample(rig.demo, tag));
      const done = await drive(rig, actor, run.id);
      const out = done.run.output as { disposition: string; reasonCodes: string[] };
      assert.equal(out.disposition, disposition, tag);
      assert.deepEqual(out.reasonCodes, reasons, tag);
      // Finish or reject the pending approval so the active-run limit is not reached.
      if (done.run.state === "WAITING_APPROVAL") {
        const approver = await makeActor(rig.store, rig.clock, "approver");
        const approval = await rig.store.getApprovalForRun(run.id);
        assert.ok(approval);
        await rig.runner.queue.decide(approver, approval.id, approval.revision, "REJECT", "test", approval.proposalHash);
      }
    }
  });
}
