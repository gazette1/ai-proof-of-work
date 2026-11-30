// Acceptance tests 4 (state transitions), 5 (idempotent creation),
// 6 (concurrent advance), 10 (lease fencing), 19-21 (replay), and the
// end-to-end template run, each on the memory store and the node:sqlite D1 store.

import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelError } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import { RUN_STATES, RUN_TRANSITIONS, canTransition } from "../../kernel/state.ts";
import type { RunState } from "../../kernel/state.ts";
import { summarizeTraces } from "../../kernel/tracing.ts";
import {
  STORE_KINDS,
  createLiveRun,
  createReplayRun,
  drive,
  example,
  firstExample,
  fixtureValueFor,
  idemKey,
  makeActor,
  makeRig,
  openaiOk,
  throwingFetch,
  waitFor,
  FakeClock,
  SeqIds,
  START,
} from "../support/harness.ts";
import type { FetchStep } from "../support/harness.ts";

function isCode(code: string) {
  return (e: unknown) => e instanceof KernelError && e.code === code;
}

test("4a. the transition table permits exactly the spec transitions", () => {
  const allowed = new Set(RUN_TRANSITIONS.map(([a, b]) => `${a}>${b}`));
  assert.equal(allowed.size, 8);
  for (const from of RUN_STATES) {
    for (const to of RUN_STATES) {
      assert.equal(canTransition(from, to), allowed.has(`${from}>${to}`), `${from} -> ${to}`);
    }
  }
  for (const terminal of ["SUCCEEDED", "REJECTED"] as RunState[]) {
    for (const to of RUN_STATES) assert.equal(canTransition(terminal, to), false);
  }
});

for (const kind of STORE_KINDS) {
  test(`4b. [${kind}] every permitted transition is exercised and others are refused`, async () => {
    const rig = await makeRig({ store: kind, policy: (p) => (p.live.requestLimitPerDay = 0) });
    const visitor = await makeActor(rig.store, rig.clock, "visitor");
    const approver = await makeActor(rig.store, rig.clock, "approver");
    const seen = new Set<string>();
    const note = (from: RunState, to: RunState) => {
      assert.ok(canTransition(from, to), `${from} -> ${to} must be permitted`);
      seen.add(`${from}>${to}`);
    };

    // CREATED -> RUNNING -> WAITING_APPROVAL -> RUNNING -> SUCCEEDED
    const a = await createReplayRun(rig, visitor, firstExample(rig.demo, "normal"));
    assert.equal(a.state, "CREATED");
    const a1 = await rig.runner.advance(visitor, a.id);
    note("CREATED", a1.run.state);
    const a2 = await drive(rig, visitor, a.id);
    note("RUNNING", a2.run.state);
    assert.equal(a2.run.state, "WAITING_APPROVAL");
    const approvalA = await rig.store.getApprovalForRun(a.id);
    assert.ok(approvalA);
    await rig.runner.queue.decide(approver, approvalA.id, approvalA.revision, "APPROVE", "ok", approvalA.proposalHash);
    const a3 = await rig.store.getRun(a.id);
    assert.ok(a3);
    note("WAITING_APPROVAL", a3.state);
    const a4 = await drive(rig, visitor, a.id);
    note("RUNNING", a4.run.state);
    assert.equal(a4.run.state, "SUCCEEDED");

    // Terminal: advance is a no-op; resume and a second decision are refused.
    const again = await rig.runner.advance(visitor, a.id);
    assert.equal(again.run.state, "SUCCEEDED");
    assert.equal(again.run.version, a4.run.version);
    await assert.rejects(rig.runner.resume(visitor, a.id), isCode("RUN_NOT_DEAD_LETTER"));
    await assert.rejects(rig.runner.queue.decide(approver, approvalA.id, approvalA.revision + 1, "REJECT", "late", approvalA.proposalHash), isCode("APPROVAL_DECIDED"));
    assert.equal(await rig.store.acquireLease(a.id, a4.run.version, "lease_x", rig.clock.now(), rig.clock.now() + 1000), false);

    // WAITING_APPROVAL -> REJECTED; REJECTED is terminal.
    const b = await createReplayRun(rig, visitor, firstExample(rig.demo, "mismatch"));
    await drive(rig, visitor, b.id);
    const approvalB = await rig.store.getApprovalForRun(b.id);
    assert.ok(approvalB);
    const waiting = await rig.store.getRun(b.id);
    assert.ok(waiting);
    assert.equal(await rig.store.acquireLease(b.id, waiting.version, "lease_y", rig.clock.now(), rig.clock.now() + 1000), false);
    await rig.runner.queue.decide(approver, approvalB.id, approvalB.revision, "REJECT", "no", approvalB.proposalHash);
    const b2 = await rig.store.getRun(b.id);
    assert.ok(b2);
    note("WAITING_APPROVAL", b2.state);
    assert.equal(b2.state, "REJECTED");
    await assert.rejects(rig.runner.resume(visitor, b.id), isCode("RUN_NOT_DEAD_LETTER"));
    assert.equal((await rig.runner.advance(visitor, b.id)).run.state, "REJECTED");

    // RUNNING -> DEAD_LETTER (missing fixture); not resumable.
    const c = await createReplayRun(rig, visitor, firstExample(rig.demo, "provider-failure"));
    const c1 = await drive(rig, visitor, c.id);
    note("RUNNING", c1.run.state);
    assert.equal(c1.run.state, "DEAD_LETTER");
    await assert.rejects(rig.runner.resume(visitor, c.id), isCode("RESUME_NOT_ELIGIBLE"));

    // CREATED -> DEAD_LETTER within the first advance (pinned versions no longer deployed).
    const d = await createReplayRun(rig, visitor, firstExample(rig.demo, "normal"));
    const stale = { ...rig.demo.runtime, versions: { ...(rig.demo.runtime.versions as Record<string, Json>), promptHash: "changed" } };
    const staleRunner = new (rig.runner.constructor as typeof import("../../kernel/workflow.ts").KernelRunner)({ ...rig.runner.deps, demo: stale });
    const d1 = await staleRunner.advance(visitor, d.id);
    note("CREATED", d1.run.state);
    assert.equal(d1.run.deadLetterCode, "RUN_VERSION_UNAVAILABLE");

    // DEAD_LETTER -> RUNNING via an authorized resume (LIVE request cap was 0, then raised by redeploy).
    const operator = await makeActor(rig.store, rig.clock, "operator");
    const e = await createLiveRun(rig, operator, firstExample(rig.demo, "normal"));
    const e1 = await drive(rig, operator, e.id);
    assert.equal(e1.run.state, "DEAD_LETTER");
    assert.equal(e1.run.deadLetterCode, "BUDGET_REQUEST_CAP");
    await assert.rejects(rig.runner.resume(visitor, e.id), isCode("NOT_FOUND"));
    const e2 = await rig.runner.resume(operator, e.id);
    note("DEAD_LETTER", e2.run.state);
    assert.equal(e2.run.state, "RUNNING");

    // Store-level refusals of transitions that are not permitted.
    assert.equal(await rig.store.reopenDeadLetter(a.id, a4.run.version, operator, rig.clock.now(), (await rig.store.getTraces(a.id))[0] as never), false);
    assert.equal(seen.size, 8, `exercised: ${[...seen].join(", ")}`);
  });

  test(`5. [${kind}] idempotent creation: same owner, key, and body return the same run; a different body is a 409`, async () => {
    const rig = await makeRig({ store: kind });
    const actor = await makeActor(rig.store, rig.clock, "visitor");
    const other = await makeActor(rig.store, rig.clock, "visitor");
    const input = example(rig.demo, firstExample(rig.demo, "normal"));
    const key = idemKey();
    const first = await rig.runner.create(actor, { mode: "REPLAY", input }, key);
    const repeat = await rig.runner.create(actor, { mode: "REPLAY", input }, key);
    assert.equal(first.created, true);
    assert.equal(repeat.created, false);
    assert.equal(repeat.run.id, first.run.id);
    const different = example(rig.demo, firstExample(rig.demo, "mismatch"));
    await assert.rejects(rig.runner.create(actor, { mode: "REPLAY", input: different }, key), (e: unknown) => e instanceof KernelError && e.status === 409);
    const otherOwner = await rig.runner.create(other, { mode: "REPLAY", input }, key);
    assert.notEqual(otherOwner.run.id, first.run.id);
    await assert.rejects(rig.runner.create(actor, { mode: "REPLAY", input }, "short"), isCode("IDEMPOTENCY_KEY_INVALID"));
  });

  test(`6. [${kind}] concurrent advance: one logical step completion and one admitted provider attempt`, async () => {
    const demoRig = await makeRig({ store: kind });
    const doc = firstExample(demoRig.demo, "normal");
    const rig = await makeRig({ store: kind, fetchSteps: [openaiOk(fixtureValueFor(demoRig.demo, doc)), openaiOk(fixtureValueFor(demoRig.demo, doc))] });
    const operator = await makeActor(rig.store, rig.clock, "operator");
    const run = await createLiveRun(rig, operator, doc);
    await rig.runner.advance(operator, run.id); // inspect
    const results = await Promise.allSettled([rig.runner.advance(operator, run.id), rig.runner.advance(operator, run.id)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(isCode("RUN_BUSY")((rejected[0] as PromiseRejectedResult).reason));
    assert.equal(rig.fetch.calls.length, 1);
    const attempts = await rig.store.getAttempts(run.id, "extract");
    assert.equal(attempts.length, 1);
    const steps = await rig.store.getSteps(run.id);
    const extract = steps.find((s) => s.stepId === "extract");
    assert.equal(extract?.state, "COMPLETED");
    assert.equal(extract?.attemptCount, 1);
    const cap = await rig.store.getCap("live", "2026-11-29");
    assert.equal(cap?.requestsUsed, 1);
  });

  test(`10. [${kind}] lease fencing: an expired holder cannot commit after another request acquires the run`, async () => {
    const demoRig = await makeRig({ store: kind });
    const doc = firstExample(demoRig.demo, "normal");
    const value = fixtureValueFor(demoRig.demo, doc);
    let releaseA: (r: Response) => void = () => {};
    const deferred: FetchStep = () => new Promise<Response>((resolve) => (releaseA = resolve));
    const rig = await makeRig({ store: kind, fetchSteps: [deferred, openaiOk(value)] });
    const operator = await makeActor(rig.store, rig.clock, "operator");
    const run = await createLiveRun(rig, operator, doc);
    await rig.runner.advance(operator, run.id); // inspect
    const holderA = rig.runner.advance(operator, run.id);
    await waitFor(() => rig.fetch.calls.length === 1);
    assert.equal(rig.fetch.calls.length, 1);
    rig.clock.advance(rig.policy.leaseMs + 1000);
    const holderB = await rig.runner.advance(operator, run.id);
    assert.equal(holderB.run.nextStepIndex, 2);
    const okResponse = openaiOk(value)("", {}) as Response;
    releaseA(okResponse);
    await assert.rejects(holderA, isCode("LEASE_LOST"));
    const attempts = await rig.store.getAttempts(run.id, "extract");
    assert.deepEqual(attempts.map((a) => a.status), ["UNKNOWN", "SUCCEEDED"]);
    const traces = await rig.store.getTraces(run.id);
    const interrupted = traces.filter((t) => (t.attributes as Record<string, Json>).status === "INTERRUPTED");
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]?.inputTokens, null);
    const after = await rig.store.getRun(run.id);
    assert.equal(after?.nextStepIndex, 2);
    const cap = await rig.store.getCap("live", "2026-11-29");
    assert.equal(cap?.requestsUsed, 2);
  });

  test(`19. [${kind}] replay determinism: identical outputs and decisions with different clocks and IDs`, async () => {
    const outputs: string[] = [];
    for (const offset of [0, 86_400_000 * 3 + 12345]) {
      const ids = new SeqIds();
      for (let i = 0; i < offset % 97; i += 1) ids.next("skip");
      const rig = await makeRig({ store: kind, clock: new FakeClock(START + offset), ids });
      const actor = await makeActor(rig.store, rig.clock, "visitor");
      const run = await createReplayRun(rig, actor, firstExample(rig.demo, "normal"));
      const done = await drive(rig, actor, run.id);
      const steps = await rig.store.getSteps(run.id);
      const approval = await rig.store.getApprovalForRun(run.id);
      outputs.push(
        JSON.stringify({
          state: done.run.state,
          output: done.run.output,
          steps: steps.map((s) => ({ id: s.stepId, state: s.state, output: s.output, hash: s.outputHash })),
          proposalHash: approval?.proposalHash,
        })
      );
    }
    assert.equal(outputs[0], outputs[1]);
  });

  test(`20. [${kind}] replay isolation: the network transport throws if invoked and replay still completes`, async () => {
    let invoked = 0;
    const transport = (async (...args: Parameters<typeof fetch>) => {
      invoked += 1;
      return throwingFetch(...args);
    }) as typeof fetch;
    const rig = await makeRig({ store: kind, transport });
    const visitor = await makeActor(rig.store, rig.clock, "visitor");
    const approver = await makeActor(rig.store, rig.clock, "approver");
    for (const tag of ["normal", "missing-field", "invalid-evidence"]) {
      const run = await createReplayRun(rig, visitor, firstExample(rig.demo, tag));
      let result = await drive(rig, visitor, run.id);
      if (result.run.state === "WAITING_APPROVAL") {
        const approval = await rig.store.getApprovalForRun(run.id);
        assert.ok(approval);
        await rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "ok", approval.proposalHash);
        result = await drive(rig, visitor, run.id);
      }
      assert.equal(result.run.state, "SUCCEEDED", tag);
    }
    assert.equal(invoked, 0);
    const traces = (await rig.store.getTraces((await rig.store.listSimulatedRecords())[0]?.runId ?? "")).filter((t) => t.kind === "provider");
    assert.ok(traces.every((t) => t.provider === "replay" && t.inputTokens === 0 && t.estimatedCostMicros === 0));
  });

  test(`21. [${kind}] replay mismatch: a missing fixture dead-letters without falling back to LIVE`, async () => {
    const rig = await makeRig({ store: kind });
    const visitor = await makeActor(rig.store, rig.clock, "visitor");
    const run = await createReplayRun(rig, visitor, firstExample(rig.demo, "provider-failure"));
    const result = await drive(rig, visitor, run.id);
    assert.equal(result.run.state, "DEAD_LETTER");
    assert.equal(result.run.deadLetterCode, "REPLAY_FIXTURE_MISSING");
    assert.match(result.run.deadLetterReason ?? "", /never calls a live model/);
    assert.equal(rig.fetch.calls.length, 0);
    const attempts = await rig.store.getAttempts(run.id, "extract");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.provider, "replay");
    assert.equal(await rig.store.getCap("live", "2026-11-29"), null);
  });

  test(`E2E. [${kind}] template workflow: create, advance, propose, approve, simulated write, traces with latency and cost`, async () => {
    const rig = await makeRig({ store: kind });
    const visitor = await makeActor(rig.store, rig.clock, "visitor");
    const approver = await makeActor(rig.store, rig.clock, "approver");
    const run = await createReplayRun(rig, visitor, firstExample(rig.demo, "normal"));
    const states: string[] = [];
    let r = await rig.runner.advance(visitor, run.id);
    states.push(r.run.state);
    while (r.run.state === "RUNNING") {
      rig.clock.advance(5);
      r = await rig.runner.advance(visitor, run.id);
      states.push(r.run.state);
    }
    assert.equal(r.run.state, "WAITING_APPROVAL");
    const pending = await rig.runner.queue.list(approver);
    assert.equal(pending.length, 1);
    const approval = pending[0];
    assert.ok(approval);
    assert.equal(await rig.store.getSimulatedRecord(run.id), null);
    await rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "Evidence matches.", approval.proposalHash);
    const done = await drive(rig, visitor, run.id);
    assert.equal(done.run.state, "SUCCEEDED");
    const record = await rig.store.getSimulatedRecord(run.id);
    assert.ok(record);
    assert.equal(record.synthetic, true);
    assert.equal(record.target, "demo-system");
    assert.equal((record.payload as Record<string, Json>).recordType, "INTAKE_MATCHED");
    const traces = await rig.store.getTraces(run.id);
    const kinds = traces.map((t) => t.kind);
    for (const k of ["step", "provider", "tool", "approval"]) assert.ok(kinds.includes(k as never), k);
    for (const t of traces) {
      assert.notEqual(t.endedAt, null);
      assert.notEqual(t.latencyMs, null);
    }
    const provider = traces.find((t) => t.kind === "provider");
    assert.equal(provider?.estimatedCostMicros, 0);
    assert.equal(provider?.reservedCostMicros, 0);
    assert.equal((provider?.attributes as Record<string, Json>).measurement, "REPLAY");
    const summary = summarizeTraces(traces);
    assert.equal(summary.estimatedCostMicros, 0);
    assert.equal(summary.unknownMetricEvents, 0);
    assert.ok(traces.some((t) => t.approvalDecision === "APPROVE"));
  });
}
