// Canonical regression snapshots of known-good outputs and simulated records.
// Usage: node scripts/update-snapshots.ts --demo _template
// Review the diff before committing; never update snapshots to hide a regression.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../kernel/contracts.ts";
import type { Json } from "../kernel/contracts.ts";
import { ApprovalQueue } from "../kernel/approvals.ts";
import type { LabeledCase } from "../kernel/evaluation.ts";
import { ReplayProvider } from "../kernel/provider-replay.ts";
import { MemoryStateStore } from "../kernel/store-memory.ts";
import { StaticToolRegistry } from "../kernel/tools.ts";
import { KernelRunner } from "../kernel/workflow.ts";
import type { Actor } from "../kernel/state.ts";
import { ROOT, argValue, demoDir, isMain, loadDemo, loadPolicyFile, readJsonl } from "../node/demo-loader.ts";

export const SNAPSHOT_PATH = join(ROOT, "tests", "snapshots", "template-regression.json");

export function snapshotPath(folder: string): string {
  return folder === "_template" ? SNAPSHOT_PATH : join(ROOT, "tests", "snapshots", `${folder}-regression.json`);
}

export async function buildSnapshot(folder = "_template"): Promise<string> {
  const demo = await loadDemo(folder);
  const policy = loadPolicyFile();
  const labels = readJsonl(join(demoDir(folder), "evaluation", "labels.jsonl")) as LabeledCase[];
  const entries: Json[] = [];
  for (const label of labels.filter((l) => l.split === "release")) {
    let t = Date.UTC(2026, 0, 1);
    let n = 0;
    const clock = { now: () => t };
    const ids = { next: (p: string) => `${p}_${String((n += 1)).padStart(6, "0")}` };
    const store = new MemoryStateStore(clock);
    const tools = new StaticToolRegistry();
    demo.registerTools(tools);
    const runner = new KernelRunner({
      store,
      demo: demo.runtime,
      clock,
      ids,
      policy,
      replay: new ReplayProvider(demo.fixtures, demo.fixtureContext),
      live: null,
      pricing: null,
      tools,
      liveEnabled: false,
    });
    const mk = async (role: Actor["role"]): Promise<Actor> => {
      const id = ids.next(`ses_${role}`);
      await store.createSession({ id, tokenHash: id, role, csrfHash: id, createdAt: t, expiresAt: t + 3_600_000, revokedAt: null });
      return { sessionId: id, role, expiresAt: t + 3_600_000 };
    };
    const visitor = await mk("visitor");
    const approver = await mk("approver");
    const input = demo.examples.get(label.exampleId) as Json;
    const { run } = await runner.create(visitor, { mode: "REPLAY", input }, `snap-${label.caseId}`);
    for (let i = 0; i < 30; i += 1) {
      t += 10;
      const r = await runner.advance(visitor, run.id);
      if (r.run.state === "WAITING_APPROVAL" && label.expected.approverDecision) {
        const a = await store.getApprovalForRun(run.id);
        if (!a) break;
        await new ApprovalQueue(store, clock, ids).decide(approver, a.id, a.revision, label.expected.approverDecision, "snapshot", a.proposalHash);
        continue;
      }
      if (r.run.state !== "RUNNING") break;
    }
    const final = await store.getRun(run.id);
    const approval = await store.getApprovalForRun(run.id);
    const record = await store.getSimulatedRecord(run.id);
    const steps = await store.getSteps(run.id);
    entries.push({
      caseId: label.caseId,
      runState: final?.state ?? null,
      deadLetterCode: final?.deadLetterCode ?? null,
      decision: final?.output ?? null,
      stepOutputHashes: steps.map((s) => ({ stepId: s.stepId, state: s.state, outputHash: s.outputHash })),
      proposal: approval ? { state: approval.state, proposalHash: approval.proposalHash, payload: (approval.proposal as Record<string, Json>).payload ?? null } : null,
      simulatedRecord: record ? { id: record.id, synthetic: record.synthetic, target: record.target, payload: record.payload } : null,
    });
  }
  return JSON.stringify(JSON.parse(canonicalJson({ schemaVersion: 1, synthetic: true, demo: folder, entries })), null, 1) + "\n";
}

async function main(): Promise<void> {
  const folder = argValue("--demo", "_template");
  const content = await buildSnapshot(folder);
  mkdirSync(join(ROOT, "tests", "snapshots"), { recursive: true });
  writeFileSync(snapshotPath(folder), content);
  process.stdout.write(`wrote ${snapshotPath(folder)}\n`);
}

if (isMain(import.meta.url)) await main();
