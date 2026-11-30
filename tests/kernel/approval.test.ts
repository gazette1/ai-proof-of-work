// Acceptance tests 23 (approval immutability), 24 (simulation enforcement),
// 25 (rejection), at the kernel boundary on both stores.

import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelError } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import type { StateStore } from "../../kernel/state.ts";
import { STORE_KINDS, createReplayRun, drive, firstExample, makeActor, makeRig } from "../support/harness.ts";
import type { Rig } from "../support/harness.ts";

function isCode(code: string) {
  return (e: unknown) => e instanceof KernelError && e.code === code;
}

async function waitingRun(rig: Rig, tag = "normal") {
  const visitor = await makeActor(rig.store, rig.clock, "visitor");
  const approver = await makeActor(rig.store, rig.clock, "approver");
  const run = await createReplayRun(rig, visitor, firstExample(rig.demo, tag));
  const waiting = await drive(rig, visitor, run.id);
  assert.equal(waiting.run.state, "WAITING_APPROVAL");
  const approval = await rig.store.getApprovalForRun(run.id);
  assert.ok(approval);
  return { visitor, approver, run: waiting.run, approval };
}

/** Overwrite a stored proposal, as an attacker with storage access might. */
function tamper(rig: Rig, approvalId: string, mutate: (p: Record<string, Json>) => void): void {
  if (rig.d1) {
    const row = rig.d1.db.prepare("SELECT proposal_json FROM approvals WHERE id = ?").get(approvalId) as { proposal_json: string };
    const p = JSON.parse(row.proposal_json) as Record<string, Json>;
    mutate(p);
    rig.d1.db.prepare("UPDATE approvals SET proposal_json = ? WHERE id = ?").run(JSON.stringify(p), approvalId);
    return;
  }
  const internal = rig.memory as unknown as { approvals: Map<string, { proposal: Record<string, Json> }> };
  const a = internal.approvals.get(approvalId);
  assert.ok(a);
  mutate(a.proposal);
}

async function recordCount(store: StateStore): Promise<number> {
  return (await store.listSimulatedRecords()).length;
}

for (const kind of STORE_KINDS) {
  test(`23a. [${kind}] a stale revision or a changed proposal hash cannot be approved`, async () => {
    const rig = await makeRig({ store: kind });
    const { approver, approval } = await waitingRun(rig);
    await assert.rejects(rig.runner.queue.decide(approver, approval.id, approval.revision + 1, "APPROVE", "", approval.proposalHash), isCode("APPROVAL_STALE"));
    await assert.rejects(rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "", "0".repeat(64)), isCode("PROPOSAL_CHANGED"));
    const after = await rig.store.getApproval(approval.id);
    assert.equal(after?.state, "PENDING");
  });

  test(`23b. [${kind}] a tampered stored proposal cannot be approved or written`, async () => {
    const rig = await makeRig({ store: kind });
    const { approver, approval, run } = await waitingRun(rig);
    tamper(rig, approval.id, (p) => {
      (p.payload as Record<string, Json>).amountMinor = 1;
    });
    await assert.rejects(rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "", approval.proposalHash), isCode("PROPOSAL_TAMPERED"));
    assert.equal((await rig.store.getRun(run.id))?.state, "WAITING_APPROVAL");
    assert.equal(await recordCount(rig.store), 0);
  });

  test(`23c. [${kind}] a proposal tampered after approval is refused at the simulated write boundary`, async () => {
    const rig = await makeRig({ store: kind });
    const { visitor, approver, approval, run } = await waitingRun(rig);
    await rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "ok", approval.proposalHash);
    tamper(rig, approval.id, (p) => {
      (p.payload as Record<string, Json>).currency = "EUR";
    });
    const result = await rig.runner.advance(visitor, run.id);
    assert.equal(result.run.state, "DEAD_LETTER");
    assert.equal(result.run.deadLetterCode, "PROPOSAL_TAMPERED");
    assert.equal(await recordCount(rig.store), 0);
  });

  test(`24. [${kind}] direct simulation without approval fails; repeated invocation creates one record`, async () => {
    const rig = await makeRig({ store: kind });
    const { visitor, approver, approval, run } = await waitingRun(rig);
    const forged = { runId: run.id, leaseToken: "forged", version: run.version, now: rig.clock.now() };
    await assert.rejects(rig.runner.queue.applyToSimulation(run.id, forged, "write", rig.clock.now()), isCode("SIMULATION_NOT_APPROVED"));
    assert.equal(await recordCount(rig.store), 0);
    await rig.runner.queue.decide(approver, approval.id, approval.revision, "APPROVE", "ok", approval.proposalHash);
    // Approved, but a caller without the run's lease still cannot write.
    await assert.rejects(rig.runner.queue.applyToSimulation(run.id, forged, "write", rig.clock.now()), isCode("LEASE_LOST"));
    assert.equal(await recordCount(rig.store), 0);
    const done = await drive(rig, visitor, run.id);
    assert.equal(done.run.state, "SUCCEEDED");
    const first = await rig.runner.queue.applyToSimulation(run.id, forged, "write", rig.clock.now());
    const second = await rig.runner.queue.applyToSimulation(run.id, forged, "write", rig.clock.now());
    assert.equal(first.id, second.id);
    assert.equal(await recordCount(rig.store), 1);
    assert.equal((await rig.runner.advance(visitor, run.id)).run.state, "SUCCEEDED");
    assert.equal(await recordCount(rig.store), 1);
  });

  test(`25. [${kind}] a rejected run never writes downstream and cannot be reopened into approval`, async () => {
    const rig = await makeRig({ store: kind });
    const { visitor, approver, approval, run } = await waitingRun(rig, "mismatch");
    const rejected = await rig.runner.queue.decide(approver, approval.id, approval.revision, "REJECT", "Amount differs.", approval.proposalHash);
    assert.equal(rejected.state, "REJECTED");
    assert.equal((await rig.store.getRun(run.id))?.state, "REJECTED");
    await assert.rejects(rig.runner.queue.decide(approver, approval.id, rejected.revision, "APPROVE", "", approval.proposalHash), isCode("APPROVAL_DECIDED"));
    await assert.rejects(rig.runner.resume(visitor, run.id), isCode("RUN_NOT_DEAD_LETTER"));
    assert.equal((await rig.runner.advance(visitor, run.id)).run.state, "REJECTED");
    const forged = { runId: run.id, leaseToken: "forged", version: 99, now: rig.clock.now() };
    await assert.rejects(rig.runner.queue.applyToSimulation(run.id, forged, "write", rig.clock.now()), isCode("SIMULATION_NOT_APPROVED"));
    assert.equal(await recordCount(rig.store), 0);
    const traces = await rig.store.getTraces(run.id);
    assert.ok(traces.some((t) => t.kind === "approval" && t.approvalDecision === "REJECT"));
  });

  test(`22a. [${kind}] visitors and operators cannot approve; unrelated sessions cannot read runs`, async () => {
    const rig = await makeRig({ store: kind });
    const { visitor, approval, run } = await waitingRun(rig);
    const operator = await makeActor(rig.store, rig.clock, "operator");
    const stranger = await makeActor(rig.store, rig.clock, "visitor");
    for (const actor of [visitor, operator]) {
      await assert.rejects(rig.runner.queue.decide(actor, approval.id, approval.revision, "APPROVE", "", approval.proposalHash), isCode("FORBIDDEN"));
      await assert.rejects(rig.runner.queue.list(actor), isCode("FORBIDDEN"));
    }
    await assert.rejects(rig.runner.getVisibleRun(stranger, run.id, "run:read"), isCode("NOT_FOUND"));
    await assert.rejects(rig.runner.advance(operator, run.id), isCode("NOT_FOUND"));
    // An approver may read approval-related runs only.
    const approver = await makeActor(rig.store, rig.clock, "approver");
    assert.equal((await rig.runner.getVisibleRun(approver, run.id, "run:read")).id, run.id);
    const unrelated = await createReplayRun(rig, stranger, firstExample(rig.demo, "normal"));
    await assert.rejects(rig.runner.getVisibleRun(approver, unrelated.id, "run:read"), isCode("NOT_FOUND"));
    // Visitors cannot create LIVE runs.
    await assert.rejects(
      rig.runner.create(visitor, { mode: "LIVE", input: rig.demo.examples.get(firstExample(rig.demo, "normal")) as Json }, "live-key-0001"),
      isCode("FORBIDDEN")
    );
  });
}
