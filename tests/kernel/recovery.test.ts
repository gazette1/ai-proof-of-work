// Acceptance tests 7, 8, 9: crash before dispatch, after response before
// commit, and after commit. A crash is simulated by a store wrapper that dies
// at a chosen call; a second runner over the same underlying store recovers.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Json } from "../../kernel/contracts.ts";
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
  FakeClock,
  SeqIds,
  templateDemo,
} from "../support/harness.ts";
import type { FetchStep } from "../support/harness.ts";
import type { PolicyConfig } from "../../kernel/policy.ts";

// 900 input tokens at 2 USD per million plus 200 output tokens at 8 USD per million (test prices).
const SETTLED_COST = 3400;

async function twoProcesses(kind: "memory" | "d1", method: "reserveAttempt" | "checkpoint", when: "before" | "after", stepsA: FetchStep[], stepsB: FetchStep[], pol?: (p: PolicyConfig) => void) {
  const clock = new FakeClock();
  const ids = new SeqIds();
  const shared = makeStore(kind, clock).store;
  const healthy = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: [], policy: pol });
  const operator = await makeActor(shared, clock, "operator");
  const run = await createLiveRun(healthy, operator, firstExample(healthy.demo, "normal"));
  await healthy.runner.advance(operator, run.id); // inspect, no provider call
  const doomed = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: stepsA, policy: pol, storeOverride: (s) => crashingStore(s, method, when) });
  const survivor = await makeRig({ sharedStore: shared, clock, ids, fetchSteps: stepsB, policy: pol });
  return { clock, shared, operator, run, doomed, survivor };
}

for (const kind of STORE_KINDS) {
  test(`7a. [${kind}] crash before dispatch: the persisted reservation is retained and recovery cannot exceed the request cap`, async () => {
    const demo = await templateDemo();
    const value = fixtureValueFor(demo, firstExample(demo, "normal"));
    const p = await twoProcesses(kind, "reserveAttempt", "after", [openaiOk(value)], [openaiOk(value)], (pol) => (pol.live.requestLimitPerDay = 1));
    await assert.rejects(p.doomed.runner.advance(p.operator, p.run.id), (e: unknown) => e instanceof SimulatedCrash);
    assert.equal(p.doomed.fetch.calls.length, 0, "no dispatch happened");
    const reserved = await p.shared.getCap("live", "2026-11-29");
    assert.equal(reserved?.requestsUsed, 1);
    assert.equal(reserved?.reservedMicros, PRIMARY_RESERVATION);
    // The lease is still held by the dead process until it expires.
    await assert.rejects(p.survivor.runner.advance(p.operator, p.run.id), (e: unknown) => (e as { code?: string }).code === "RUN_BUSY");
    p.clock.advance(46_000);
    const result = await p.survivor.runner.advance(p.operator, p.run.id);
    assert.equal(result.run.state, "DEAD_LETTER");
    assert.equal(result.run.deadLetterCode, "BUDGET_REQUEST_CAP");
    assert.equal(p.survivor.fetch.calls.length, 0);
    const cap = await p.shared.getCap("live", "2026-11-29");
    assert.equal(cap?.requestsUsed, 1);
    assert.equal(cap?.reservedMicros, PRIMARY_RESERVATION);
    const attempts = await p.shared.getAttempts(p.run.id, "extract");
    assert.deepEqual(attempts.map((a) => a.status), ["UNKNOWN"]);
    assert.equal(attempts[0]?.settledMicros, null);
  });

  test(`7b. [${kind}] crash before dispatch: recovery with capacity makes one new attempt and keeps the old reservation`, async () => {
    const demo = await templateDemo();
    const value = fixtureValueFor(demo, firstExample(demo, "normal"));
    const p = await twoProcesses(kind, "reserveAttempt", "after", [], [openaiOk(value)]);
    await assert.rejects(p.doomed.runner.advance(p.operator, p.run.id), (e: unknown) => e instanceof SimulatedCrash);
    p.clock.advance(46_000);
    const result = await p.survivor.runner.advance(p.operator, p.run.id);
    assert.equal(result.run.nextStepIndex, 2);
    assert.equal(p.survivor.fetch.calls.length, 1);
    const cap = await p.shared.getCap("live", "2026-11-29");
    assert.equal(cap?.requestsUsed, 2);
    assert.equal(cap?.reservedMicros, PRIMARY_RESERVATION);
    assert.equal(cap?.settledMicros, SETTLED_COST);
    assert.ok((cap?.settledMicros ?? 0) + (cap?.reservedMicros ?? 0) <= p.survivor.policy.live.dollarLimitMicrosPerDay);
  });

  test(`8. [${kind}] crash after response, before commit: recovery retries, records the interruption, and retains the reservation`, async () => {
    const demo = await templateDemo();
    const value = fixtureValueFor(demo, firstExample(demo, "normal"));
    const p = await twoProcesses(kind, "checkpoint", "before", [openaiOk(value)], [openaiOk(value)]);
    await assert.rejects(p.doomed.runner.advance(p.operator, p.run.id), (e: unknown) => e instanceof SimulatedCrash);
    assert.equal(p.doomed.fetch.calls.length, 1, "the response arrived before the crash");
    p.clock.advance(46_000);
    const result = await p.survivor.runner.advance(p.operator, p.run.id);
    assert.equal(result.run.nextStepIndex, 2);
    assert.equal(p.survivor.fetch.calls.length, 1, "at-least-once: the model call was repeated");
    const attempts = await p.shared.getAttempts(p.run.id, "extract");
    assert.deepEqual(attempts.map((a) => a.status), ["UNKNOWN", "SUCCEEDED"]);
    const cap = await p.shared.getCap("live", "2026-11-29");
    assert.equal(cap?.reservedMicros, PRIMARY_RESERVATION, "ambiguous attempt keeps its full reservation");
    assert.equal(cap?.settledMicros, SETTLED_COST);
    const traces = await p.shared.getTraces(p.run.id);
    const interrupted = traces.filter((t) => (t.attributes as Record<string, Json>).status === "INTERRUPTED");
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]?.inputTokens, null, "unknown usage is null, not zero");
    assert.equal(interrupted[0]?.estimatedCostMicros, null);
    assert.equal((interrupted[0]?.attributes as Record<string, Json>).usage, "UNKNOWN");
    assert.ok(traces.some((t) => t.kind === "recovery" && (t.attributes as Record<string, Json>).status === "RECOVERED"));
  });

  test(`9. [${kind}] crash after commit: resume reuses the completed step without another provider call`, async () => {
    const demo = await templateDemo();
    const value = fixtureValueFor(demo, firstExample(demo, "normal"));
    const p = await twoProcesses(kind, "checkpoint", "after", [openaiOk(value)], []);
    await assert.rejects(p.doomed.runner.advance(p.operator, p.run.id), (e: unknown) => e instanceof SimulatedCrash);
    const result = await p.survivor.runner.advance(p.operator, p.run.id);
    assert.equal(result.run.nextStepIndex, 3, "decide ran next; extract was reused");
    assert.equal(p.doomed.fetch.calls.length + p.survivor.fetch.calls.length, 1);
    const attempts = await p.shared.getAttempts(p.run.id, "extract");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.status, "SUCCEEDED");
    const steps = await p.shared.getSteps(p.run.id);
    assert.equal(steps.find((s) => s.stepId === "extract")?.attemptCount, 1);
  });
}
