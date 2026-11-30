// Acceptance tests 14 (request cap race), 15 (dollar cap race), 17 (settlement),
// and 18 (UTC boundary), on the memory store and the node:sqlite D1 store.

import { test } from "node:test";
import assert from "node:assert/strict";
import { StoreLimits } from "../../kernel/limits.ts";
import { makeTrace } from "../../kernel/tracing.ts";
import type { Fence } from "../../kernel/state.ts";
import {
  PRIMARY_RESERVATION,
  STORE_KINDS,
  SimulatedCrash,
  crashingStore,
  createLiveRun,
  firstExample,
  fixtureValueFor,
  makeActor,
  makeRig,
  makeStore,
  openaiOk,
  templateDemo,
  testPricing,
  waitFor,
  FakeClock,
  SeqIds,
} from "../support/harness.ts";
import type { FetchStep, Rig } from "../support/harness.ts";

async function runsAtExtract(rig: Rig, count: number) {
  const out: { actor: Awaited<ReturnType<typeof makeActor>>; runId: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const actor = await makeActor(rig.store, rig.clock, "operator");
    const run = await createLiveRun(rig, actor, firstExample(rig.demo, "normal"));
    await rig.runner.advance(actor, run.id);
    out.push({ actor, runId: run.id });
  }
  return out;
}

for (const kind of STORE_KINDS) {
  test(`14. [${kind}] request cap race: with one slot left, exactly one of 20 concurrent attempts is admitted`, async () => {
    const demo = await templateDemo();
    const v = fixtureValueFor(demo, firstExample(demo, "normal"));
    const replies: FetchStep[] = Array.from({ length: 22 }, () => openaiOk(v));
    const rig = await makeRig({ store: kind, fetchSteps: replies, policy: (p) => (p.live.requestLimitPerDay = 3) });
    const warm = await runsAtExtract(rig, 2);
    for (const w of warm) await rig.runner.advance(w.actor, w.runId);
    assert.equal((await rig.store.getCap("live", "2026-11-29"))?.requestsUsed, 2);
    const contenders = await runsAtExtract(rig, 20);
    const before = rig.fetch.calls.length;
    await Promise.all(contenders.map((c) => rig.runner.advance(c.actor, c.runId)));
    assert.equal(rig.fetch.calls.length - before, 1);
    const cap = await rig.store.getCap("live", "2026-11-29");
    assert.equal(cap?.requestsUsed, 3);
    let deadLettered = 0;
    for (const c of contenders) {
      const run = await rig.store.getRun(c.runId);
      if (run?.deadLetterCode === "BUDGET_REQUEST_CAP") deadLettered += 1;
    }
    assert.equal(deadLettered, 19);
  });

  test(`15. [${kind}] dollar cap race: concurrent reservations never push settled plus reserved past the cap`, async () => {
    const demo = await templateDemo();
    const v = fixtureValueFor(demo, firstExample(demo, "normal"));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: FetchStep = async () => {
      await gate;
      return openaiOk(v)("", {}) as Response;
    };
    const limit = Math.floor(PRIMARY_RESERVATION * 2.5);
    const rig = await makeRig({ store: kind, fetchSteps: Array.from({ length: 20 }, () => slow), policy: (p) => (p.live.dollarLimitMicrosPerDay = limit) });
    const contenders = await runsAtExtract(rig, 20);
    const pending = contenders.map((c) => rig.runner.advance(c.actor, c.runId));
    await waitFor(() => rig.fetch.calls.length >= 2);
    // Let any further admissions settle in before checking the invariant mid-flight.
    await new Promise((r) => setTimeout(r, 20));
    const mid = await rig.store.getCap("live", "2026-11-29");
    assert.ok(mid);
    assert.ok(mid.settledMicros + mid.reservedMicros <= mid.dollarLimitMicros);
    assert.equal(rig.fetch.calls.length, 2, "only two maximum-cost reservations fit under 2.5x");
    release();
    await Promise.all(pending);
    const end = await rig.store.getCap("live", "2026-11-29");
    assert.ok(end);
    assert.ok(end.settledMicros + end.reservedMicros <= end.dollarLimitMicros);
    assert.equal(end.reservedMicros, 0);
    assert.equal(end.settledMicros, 2 * 3400);
  });

  test(`17. [${kind}] settlement: a duplicate settlement cannot refund twice; unknown usage retains the reservation`, async () => {
    const clock = new FakeClock();
    const { store } = makeStore(kind, clock);
    const ids = new SeqIds();
    const rig = await makeRig({ sharedStore: store, clock, ids });
    const actor = await makeActor(store, clock, "operator");
    const run = await createLiveRun(rig, actor, firstExample(rig.demo, "normal"));
    assert.ok(await store.acquireLease(run.id, run.version, "lease_t", clock.now(), clock.now() + 45_000));
    const fence: Fence = { runId: run.id, leaseToken: "lease_t", version: run.version + 1, now: clock.now() };
    const limits = new StoreLimits(store, testPricing(), () => clock.now());
    const reserve = (attempt: number) =>
      limits.reserveAttempt({
        attemptId: `att_${attempt}`,
        runId: run.id,
        stepId: "extract",
        attempt,
        scope: "live",
        utcDay: "2026-11-29",
        provider: "openai",
        model: "test-primary-model",
        reservedMicros: PRIMARY_RESERVATION,
        pricingVersion: "test-prices-1",
        requestLimit: 10,
        dollarLimitMicros: 1_000_000,
        now: clock.now(),
        charge: true,
        fence,
        openTrace: makeTrace({ id: `trc_${attempt}`, runId: run.id, stepId: "extract", attempt, kind: "provider", startedAt: clock.now(), reservedCostMicros: PRIMARY_RESERVATION }),
      });
    await reserve(1);
    await limits.settleAttempt("att_1", { model: "test-primary-model", inputTokens: 900, outputTokens: 200, providerRequestId: null });
    const once = await store.getCap("live", "2026-11-29");
    await limits.settleAttempt("att_1", { model: "test-primary-model", inputTokens: 900, outputTokens: 200, providerRequestId: null });
    await Promise.all([
      store.settleAttempt({ attemptId: "att_1", status: "SUCCEEDED", settledMicros: 0, providerRequestId: null }, clock.now()),
      store.settleAttempt({ attemptId: "att_1", status: "SUCCEEDED", settledMicros: 0, providerRequestId: null }, clock.now()),
    ]);
    const twice = await store.getCap("live", "2026-11-29");
    assert.deepEqual(twice, once, "repeated settlement changes nothing");
    assert.equal(once?.reservedMicros, 0);
    assert.equal(once?.settledMicros, 3400);

    await reserve(2);
    await limits.retainUnknownReservation("att_2", "timeout");
    const retained = await store.getCap("live", "2026-11-29");
    assert.equal(retained?.reservedMicros, PRIMARY_RESERVATION);
    assert.equal(retained?.settledMicros, 3400);
    assert.equal((await store.getAttempt("att_2"))?.status, "UNKNOWN");
    // A late settlement of an UNKNOWN attempt is refused; the reservation stays.
    await limits.settleAttempt("att_2", { model: "test-primary-model", inputTokens: 1, outputTokens: 1, providerRequestId: null });
    assert.deepEqual(await store.getCap("live", "2026-11-29"), retained);
  });

  test(`18. [${kind}] UTC boundary: attempts are charged to the reservation day and old reservations are not refunded at midnight`, async () => {
    const demo = await templateDemo();
    const v = fixtureValueFor(demo, firstExample(demo, "normal"));
    const clock = new FakeClock(Date.UTC(2026, 10, 29, 23, 59, 50));
    const ids = new SeqIds();
    const shared = makeStore(kind, clock).store;
    const healthy = await makeRig({ sharedStore: shared, clock, ids });
    const operator = await makeActor(shared, clock, "operator");
    const runA = await createLiveRun(healthy, operator, firstExample(demo, "normal"));
    await healthy.runner.advance(operator, runA.id);
    const doomed = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: [openaiOk(v)], storeOverride: (s) => crashingStore(s, "checkpoint", "before") });
    await assert.rejects(doomed.runner.advance(operator, runA.id), (e: unknown) => e instanceof SimulatedCrash);
    clock.advance(46_000); // now 2026-11-30 00:00:36 UTC
    const survivor = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: [openaiOk(v)] });
    await survivor.runner.advance(operator, runA.id);
    const day1 = await shared.getCap("live", "2026-11-29");
    const day2 = await shared.getCap("live", "2026-11-30");
    assert.equal(day1?.requestsUsed, 1);
    assert.equal(day1?.reservedMicros, PRIMARY_RESERVATION, "the ambiguous reservation stays on its day");
    assert.equal(day1?.settledMicros, 0);
    assert.equal(day2?.requestsUsed, 1);
    assert.equal(day2?.reservedMicros, 0);
    assert.equal(day2?.settledMicros, 3400);

    // A reservation made before midnight and settled after it settles on its own day.
    const clock2 = new FakeClock(Date.UTC(2026, 10, 29, 23, 59, 59));
    let release: (r: Response) => void = () => {};
    const deferred: FetchStep = () => new Promise<Response>((resolve) => (release = resolve));
    const rig = await makeRig({ store: kind, clock: clock2, fetchSteps: [deferred] });
    const op2 = await makeActor(rig.store, clock2, "operator");
    const runB = await createLiveRun(rig, op2, firstExample(demo, "normal"));
    await rig.runner.advance(op2, runB.id);
    const pending = rig.runner.advance(op2, runB.id);
    await waitFor(() => rig.fetch.calls.length === 1);
    clock2.advance(2000);
    release(openaiOk(v)("", {}) as Response);
    await pending;
    const d1 = await rig.store.getCap("live", "2026-11-29");
    assert.equal(d1?.settledMicros, 3400);
    assert.equal(d1?.reservedMicros, 0);
    assert.equal(await rig.store.getCap("live", "2026-11-30"), null);
  });
}
