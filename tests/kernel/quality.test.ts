// Acceptance tests 31 (regression snapshots), 32 (store parity), 33 (seed
// reproducibility), and the kernel freeze check (no demo-specific branches).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import type { StateStore } from "../../kernel/state.ts";
import { generate } from "../../demos/_template/generator.ts";
import type { GeneratorConfig } from "../../demos/_template/generator.ts";
import { ROOT, demoDir, readJson } from "../../node/demo-loader.ts";
import { SNAPSHOT_PATH, buildSnapshot } from "../../scripts/update-snapshots.ts";
import { renderGenerated, jsonl } from "../../scripts/generate-data.ts";
import {
  FakeClock,
  SeqIds,
  anthropicOk,
  crashingStore,
  createLiveRun,
  createReplayRun,
  drive,
  driveWithClock,
  firstExample,
  fixtureValueFor,
  makeActor,
  makeRig,
  makeStore,
  openaiOk,
  status,
  templateDemo,
} from "../support/harness.ts";
import type { StoreKind } from "../support/harness.ts";

test("31. regression: known-good outputs and simulated records match the committed canonical snapshot", async () => {
  const expected = readFileSync(SNAPSHOT_PATH, "utf8").replace(/\r\n/g, "\n");
  const actual = await buildSnapshot();
  assert.equal(actual, expected, "Outputs changed. Review the change, then run npm run update-snapshots only if it is intended.");
  const parsed = JSON.parse(expected) as { entries: { simulatedRecord: { synthetic: boolean } | null }[] };
  assert.ok(parsed.entries.length >= 30);
  assert.ok(parsed.entries.some((e) => e.simulatedRecord !== null));
  assert.ok(parsed.entries.filter((e) => e.simulatedRecord).every((e) => e.simulatedRecord?.synthetic === true));
});

/** Same operation sequence against a store; returns a normalized dump of everything it wrote. */
async function scriptedSequence(kind: StoreKind): Promise<string> {
  const demo = await templateDemo();
  const clock = new FakeClock();
  const ids = new SeqIds();
  const shared = makeStore(kind, clock).store;
  const v = fixtureValueFor(demo, firstExample(demo, "normal"));
  const rig = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: [status(500), status(429, "{}", { "retry-after": "3" }), status(500), anthropicOk(v), openaiOk(v)] });
  const visitor = await makeActor(shared, clock, "visitor");
  const operator = await makeActor(shared, clock, "operator");
  const approver = await makeActor(shared, clock, "approver");
  const runIds: string[] = [];
  const decideAll = async (runId: string, decision: "APPROVE" | "REJECT") => {
    const a = await shared.getApprovalForRun(runId);
    if (a && a.state === "PENDING") await rig.runner.queue.decide(approver, a.id, a.revision, decision, "parity", a.proposalHash);
  };
  for (const [tag, decision] of [
    ["normal", "APPROVE"],
    ["mismatch", "REJECT"],
    ["invalid-evidence", "APPROVE"],
    ["provider-failure", "APPROVE"],
  ] as const) {
    const r = await createReplayRun(rig, visitor, firstExample(demo, tag));
    runIds.push(r.id);
    await drive(rig, visitor, r.id);
    clock.advance(7);
    await decideAll(r.id, decision);
    await drive(rig, visitor, r.id);
  }
  const live = await createLiveRun(rig, operator, firstExample(demo, "normal"));
  runIds.push(live.id);
  await driveWithClock(rig, operator, live.id);
  // Crash after a reservation, then recover through a second runner.
  const crashRun = await createLiveRun(rig, operator, firstExample(demo, "normal"));
  runIds.push(crashRun.id);
  await rig.runner.advance(operator, crashRun.id);
  const doomed = await makeRig({ sharedStore: shared, clock, ids, storeOverride: (s: StateStore) => crashingStore(s, "reserveAttempt", "after") });
  await doomed.runner.advance(operator, crashRun.id).catch(() => undefined);
  clock.advance(46_000);
  await driveWithClock(rig, operator, crashRun.id);
  await decideAll(live.id, "APPROVE");
  await drive(rig, operator, live.id);

  const dump: Record<string, Json> = {};
  for (const id of runIds) {
    const run = await shared.getRun(id);
    dump[id] = {
      run: run as unknown as Json,
      steps: (await shared.getSteps(id)) as unknown as Json,
      traces: (await shared.getTraces(id)) as unknown as Json,
      approval: (await shared.getApprovalForRun(id)) as unknown as Json,
      attempts: [...(await shared.getAttempts(id, "extract"))] as unknown as Json,
      record: (await shared.getSimulatedRecord(id)) as unknown as Json,
    };
  }
  dump.cap = (await shared.getCap("live", "2026-11-29")) as unknown as Json;
  dump.records = (await shared.listSimulatedRecords()) as unknown as Json;
  // Session IDs and idempotency keys come from process-wide test counters, not from the store.
  return canonicalJson(dump).replace(/ses_[a-z]+_\d{4}/g, "ses_N").replace(/test-key-\d{6}/g, "test-key-N");
}

test("32. store parity: the same operation sequence yields equivalent normalized state in memory and node:sqlite D1", async () => {
  const memory = await scriptedSequence("memory");
  const d1 = await scriptedSequence("d1");
  assert.ok(memory.length > 5000);
  if (memory !== d1) {
    const a = JSON.parse(memory) as Record<string, unknown>;
    const b = JSON.parse(d1) as Record<string, unknown>;
    for (const key of Object.keys(a)) {
      assert.equal(canonicalJson(b[key] as Json), canonicalJson(a[key] as Json), `difference under ${key}`);
    }
  }
  assert.equal(d1, memory);
});

test("33. seed reproducibility: same seed gives byte-identical examples and labels; a changed seed changes records", async () => {
  const config = readJson(join(demoDir("_template"), "data", "generator.json")) as GeneratorConfig;
  const a = await generate(config);
  const b = await generate(config);
  assert.equal(jsonl(a.examples), jsonl(b.examples));
  assert.equal(jsonl(a.labels), jsonl(b.labels));
  assert.equal(jsonl(a.fixtures), jsonl(b.fixtures));
  const c = await generate({ ...config, seed: config.seed + 1 });
  assert.notEqual(jsonl(c.examples), jsonl(a.examples));
  assert.ok(a.examples.every((e) => e.synthetic === true));
  assert.ok(a.labels.every((l) => l.synthetic === true));
  assert.ok(a.fixtures.every((f) => f.synthetic === true && f.origin === "authored"));
  // Calibration and release cases are disjoint.
  const rel = new Set(a.labels.filter((l) => l.split === "release").map((l) => l.exampleId));
  assert.ok(a.labels.filter((l) => l.split === "calibration").every((l) => !rel.has(l.exampleId)));
  // The committed files are exactly the generator output.
  for (const [path, content] of Object.entries(await renderGenerated("_template"))) {
    assert.equal(readFileSync(path, "utf8").replace(/\r\n/g, "\n"), content, path);
  }
});

test("7 (freeze). kernel code contains no demo-specific branches or identifiers", () => {
  const forbidden = /_template|intake|remittance|ACCT-|accountId|amountMinor|demos\//i;
  for (const name of readdirSync(join(ROOT, "kernel"))) {
    const text = readFileSync(join(ROOT, "kernel", name), "utf8");
    assert.ok(!forbidden.test(text), `kernel/${name} references demo-specific code`);
  }
});

for (const kind of ["memory", "d1"] as const) {
  test(`cleanup. [${kind}] expired runs, rate buckets, and unreferenced sessions are removed in bounded batches`, async () => {
    const rig = await makeRig({ store: kind });
    const visitor = await makeActor(rig.store, rig.clock, "visitor");
    const lonely = await makeActor(rig.store, rig.clock, "visitor");
    const runs = [];
    for (const tag of ["normal", "mismatch", "invalid-evidence"]) runs.push(await createReplayRun(rig, visitor, firstExample(rig.demo, tag)));
    await drive(rig, visitor, runs[2]?.id ?? "");
    await rig.store.consumeRateLimit("k", 0, 10, rig.clock.now() + 1000);
    assert.deepEqual(await rig.store.cleanupExpired(rig.clock.now(), 10), { runs: 0, sessions: 0, rateBuckets: 0 });
    rig.clock.advance(rig.policy.runTtlMs + 1);
    const first = await rig.store.cleanupExpired(rig.clock.now(), 2);
    assert.equal(first.runs, 2, "bounded by the limit");
    const second = await rig.store.cleanupExpired(rig.clock.now(), 2);
    assert.equal(second.runs, 1);
    assert.equal(first.rateBuckets + second.rateBuckets, 1);
    assert.ok(first.sessions + second.sessions >= 1, "the unreferenced expired session is removed");
    for (const r of runs) {
      assert.equal(await rig.store.getRun(r.id), null);
      assert.equal((await rig.store.getTraces(r.id)).length, 0);
    }
    void lonely;
  });
}
