// Proposals, immutable decisions, and simulation authorization.
// The only write path to the simulated downstream system is
// ApprovalQueue.applyToSimulation, which requires an APPROVED decision whose
// proposal hash matches the stored, revalidated proposal.

import {
  KernelError,
  arr,
  canonicalJson,
  defineContract,
  hashJson,
  int,
  jsonValue,
  literal,
  obj,
  oneOf,
  sha256,
  str,
} from "./contracts.ts";
import type { Contract, Json } from "./contracts.ts";
import { authorize } from "./policy.ts";
import type {
  Actor,
  ApprovalRecord,
  Clock,
  Fence,
  IdGenerator,
  SimulatedRecord,
  StateStore,
} from "./state.ts";
import { makeTrace } from "./tracing.ts";

export interface EvidenceReference {
  documentId: string;
  field: string;
  start: number;
  end: number;
  quote: string;
}

export interface ProposedAction {
  schemaVersion: 1;
  synthetic: true;
  kind: "SIMULATED_RECORD_WRITE";
  target: "demo-system";
  payload: Json;
  evidence: EvidenceReference[];
  proposalHash: string;
}

export const EvidenceReferenceCheck = obj({
  documentId: str({ min: 1, max: 64 }),
  field: str({ min: 1, max: 64, pattern: /^[A-Za-z][A-Za-z0-9_]*$/ }),
  start: int({ min: 0, max: 12_000 }),
  end: int({ min: 0, max: 12_000 }),
  quote: str({ min: 1, max: 500 }),
});

export const ProposedActionContract: Contract<ProposedAction> = defineContract<ProposedAction>(
  "proposed-action",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    kind: literal("SIMULATED_RECORD_WRITE"),
    target: literal("demo-system"),
    payload: jsonValue({ maxDepth: 8 }),
    evidence: arr(EvidenceReferenceCheck, { max: 20 }),
    proposalHash: str({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ }),
  })
);

/** Hash of the proposal content, excluding the hash field itself. */
export async function proposalHashOf(action: Omit<ProposedAction, "proposalHash"> | ProposedAction): Promise<string> {
  const { proposalHash: _omit, ...content } = action as ProposedAction;
  return sha256(canonicalJson(content as unknown as Json));
}

export async function buildProposal(payload: Json, evidence: EvidenceReference[]): Promise<ProposedAction> {
  const base = {
    schemaVersion: 1 as const,
    synthetic: true as const,
    kind: "SIMULATED_RECORD_WRITE" as const,
    target: "demo-system" as const,
    payload,
    evidence,
  };
  return { ...base, proposalHash: await proposalHashOf(base) };
}

/** Revalidate a stored proposal and confirm its hash. Throws on tampering. */
export async function verifyStoredProposal(approval: ApprovalRecord): Promise<ProposedAction> {
  const check = ProposedActionContract.validate(approval.proposal);
  if (!check.ok) throw new KernelError("PROPOSAL_INVALID", "The stored proposal failed validation.", 409);
  const recomputed = await proposalHashOf(check.value);
  if (recomputed !== approval.proposalHash || check.value.proposalHash !== approval.proposalHash) {
    throw new KernelError("PROPOSAL_TAMPERED", "The stored proposal does not match its hash. Create a new run.", 409);
  }
  return check.value;
}

export interface SimulationOutput {
  schemaVersion: 1;
  synthetic: true;
  recordId: string;
  approvalId: string;
  proposalHash: string;
}

export const SimulationOutputContract: Contract<SimulationOutput> = defineContract<SimulationOutput>(
  "simulation-output",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    recordId: str({ min: 1, max: 100 }),
    approvalId: str({ min: 1, max: 100 }),
    proposalHash: str({ min: 64, max: 64 }),
  })
);

export const DecisionBodyContract = defineContract<{
  decision: "APPROVE" | "REJECT";
  expectedRevision: number;
  proposalHash: string;
  reason: string;
}>(
  "approval-decision-body",
  1,
  obj({
    decision: oneOf(["APPROVE", "REJECT"]),
    expectedRevision: int({ min: 1, max: 1000 }),
    proposalHash: str({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ }),
    reason: str({ min: 0, max: 500 }),
  })
);

export class ApprovalQueue {
  private readonly store: StateStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;

  constructor(store: StateStore, clock: Clock, ids: IdGenerator) {
    this.store = store;
    this.clock = clock;
    this.ids = ids;
  }

  async list(actor: Actor, limit = 50): Promise<ApprovalRecord[]> {
    authorize(actor, "approval:list", undefined, this.clock.now());
    return this.store.listPendingApprovals(Math.min(Math.max(limit, 1), 100));
  }

  async decide(
    actor: Actor,
    approvalId: string,
    expectedRevision: number,
    decision: "APPROVE" | "REJECT",
    reason: string,
    expectedProposalHash: string
  ): Promise<ApprovalRecord> {
    const now = this.clock.now();
    authorize(actor, "approval:decide", undefined, now);
    const approval = await this.store.getApproval(approvalId);
    if (!approval) throw new KernelError("NOT_FOUND", "Approval not found.", 404);
    const proposal = await verifyStoredProposal(approval);
    if (expectedProposalHash !== approval.proposalHash) {
      throw new KernelError("PROPOSAL_CHANGED", "The proposal changed since it was displayed. Reload and review it again.", 409);
    }
    if (approval.state !== "PENDING") {
      throw new KernelError("APPROVAL_DECIDED", "This proposal has already been decided and cannot change.", 409);
    }
    if (approval.revision !== expectedRevision) {
      throw new KernelError("APPROVAL_STALE", "The proposal revision is stale. Reload and review it again.", 409);
    }
    const ok = await this.store.decideApproval({
      approvalId,
      expectedRevision,
      expectedProposalHash: proposal.proposalHash,
      decision,
      decidedBy: actor.sessionId,
      reason,
      now,
      trace: makeTrace({
        id: this.ids.next("trc"),
        runId: approval.runId,
        stepId: "approval",
        attempt: 0,
        kind: "approval",
        startedAt: approval.createdAt,
        endedAt: now,
        validation: "PASS",
        approvalDecision: decision,
        attributes: { status: "DECIDED", approvalId, proposalHash: proposal.proposalHash, role: actor.role, usage: "NOT_APPLICABLE" },
      }),
    });
    if (!ok) throw new KernelError("APPROVAL_CONFLICT", "The proposal could not be decided in its current state.", 409);
    const updated = await this.store.getApproval(approvalId);
    if (!updated) throw new KernelError("NOT_FOUND", "Approval not found.", 404);
    return updated;
  }

  /**
   * Write the approved payload to the simulated downstream system exactly
   * once and complete the simulation step and the run in the same transaction.
   */
  async applyToSimulation(runId: string, fence: Fence, stepId: string, startedAt: number): Promise<SimulatedRecord> {
    const existing = await this.store.getSimulatedRecord(runId);
    if (existing) return existing;
    const approval = await this.store.getApprovalForRun(runId);
    if (!approval || approval.state !== "APPROVED") {
      throw new KernelError("SIMULATION_NOT_APPROVED", "The simulated write requires an approved proposal.", 409);
    }
    const proposal = await verifyStoredProposal(approval);
    const recordId = `sim_${runId}`;
    const output: SimulationOutput = {
      schemaVersion: 1,
      synthetic: true,
      recordId,
      approvalId: approval.id,
      proposalHash: proposal.proposalHash,
    };
    const now = this.clock.now();
    const outcome = await this.store.commitSimulation({
      fence: { ...fence, now },
      stepId,
      recordId,
      expectedProposalHash: proposal.proposalHash,
      payload: proposal.payload,
      output: output as unknown as Json,
      outputHash: await hashJson(output as unknown as Json),
      traceInsert: [
        makeTrace({
          id: this.ids.next("trc"),
          runId,
          stepId,
          attempt: 1,
          kind: "step",
          startedAt,
          endedAt: now,
          validation: "PASS",
          approvalDecision: "APPROVE",
          attributes: { status: "SIMULATED_WRITE", recordId, approvalId: approval.id, proposalHash: proposal.proposalHash, usage: "NOT_APPLICABLE" },
        }),
      ],
    });
    if (outcome === "NOT_APPROVED") {
      throw new KernelError("SIMULATION_NOT_APPROVED", "The simulated write requires an approved proposal.", 409);
    }
    if (outcome === "FENCED") throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
    const record = await this.store.getSimulatedRecord(runId);
    if (!record) throw new KernelError("SIMULATION_MISSING", "The simulated record could not be read back.", 500);
    return record;
  }
}
