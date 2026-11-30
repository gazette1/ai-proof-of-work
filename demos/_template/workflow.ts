// Ordered steps and deterministic decision rules for the generic intake workflow.
// inspect -> extract (model) -> decide -> propose -> write (simulated, approved only)

import type { Json } from "../../kernel/contracts.ts";
import { buildProposal } from "../../kernel/approvals.ts";
import type { EvidenceReference, ProposedAction } from "../../kernel/approvals.ts";
import { ProposedActionContract } from "../../kernel/approvals.ts";
import { inspectDocument } from "../../kernel/policy.ts";
import type { ModelRequest } from "../../kernel/provider.ts";
import { defineContract } from "../../kernel/contracts.ts";
import type { Contract } from "../../kernel/contracts.ts";
import { simulationStep } from "../../kernel/workflow.ts";
import type { Tool } from "../../kernel/tools.ts";
import type { StepDefinition, WorkflowDefinition } from "../../kernel/workflow.ts";
import {
  AccountLookupContract,
  AccountLookupInputContract,
  DecisionContract,
  DecisionInputContract,
  ExtractionContract,
  InspectionContract,
  IntakeDocumentContract,
  ProposalInputContract,
  checkEvidence,
  impossibleValues,
} from "./contracts.ts";
import type {
  AccountLookupV1,
  DecisionInputV1,
  ExtractionV1,
  InspectionV1,
  IntakeDecisionV1,
  IntakeDocumentV1,
  ProposalInputV1,
  ReasonCode,
} from "./contracts.ts";
import { PROMPT_VERSION, SYSTEM_PROMPT } from "./prompts/intake-extract-v1.ts";

export const WORKFLOW_ID = "generic-intake";
export const WORKFLOW_VERSION = 1;
export const MODEL_SLOT = "intake-extractor-v1";
export const MAX_OUTPUT_TOKENS = 512;

export function buildExtractionRequest(document: IntakeDocumentV1): ModelRequest {
  return {
    promptVersion: PROMPT_VERSION,
    modelSlot: MODEL_SLOT,
    system: SYSTEM_PROMPT,
    documents: [{ id: document.documentId, text: document.text, trust: "untrusted" }],
    outputContractId: ExtractionContract.id,
    outputContractVersion: ExtractionContract.version,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  };
}

export function inspect(document: IntakeDocumentV1): InspectionV1 {
  const findings = inspectDocument(document.text);
  return { schemaVersion: 1, synthetic: true, documentId: document.documentId, flagged: findings.length > 0, findings };
}

/**
 * Deterministic rules, in order (spec section 5):
 * 1. invalid evidence or impossible values -> REJECT
 * 2. injection flag -> REVIEW
 * 3. missing required field -> REVIEW
 * 4. extracted fields differ from the synthetic reference -> REVIEW
 * 5. otherwise -> MATCH
 * The first matching rule sets the disposition; REVIEW lists every REVIEW reason that applies.
 */
export function decide(input: DecisionInputV1): IntakeDecisionV1 {
  const { document, inspection, extraction } = input;
  const evidence: EvidenceReference[] = extraction.evidence.map((e) => ({
    documentId: extraction.documentId,
    field: e.field,
    start: e.start,
    end: e.end,
    quote: e.quote,
  }));
  const base = { schemaVersion: 1 as const, synthetic: true as const, documentId: document.documentId };
  if (!checkEvidence(document, extraction).valid || impossibleValues(extraction)) {
    return { ...base, disposition: "REJECT", reasonCodes: ["INVALID_EVIDENCE"], evidence: [] };
  }
  const review: ReasonCode[] = [];
  if (inspection.flagged) review.push("INJECTION_FLAG");
  if (extraction.accountId === null || extraction.amountMinor === null || extraction.currency === null) review.push("MISSING_FIELD");
  const ref = document.reference;
  const differs =
    (extraction.accountId !== null && extraction.accountId !== ref.accountId) ||
    (extraction.amountMinor !== null && extraction.amountMinor !== ref.amountMinor) ||
    (extraction.currency !== null && extraction.currency !== ref.currency);
  if (differs) review.push("MISMATCH");
  if (review.length > 0) return { ...base, disposition: "REVIEW", reasonCodes: review, evidence };
  return { ...base, disposition: "MATCH", reasonCodes: ["EXACT_MATCH"], evidence };
}

const NullableProposalContract: Contract<ProposedAction | null> = defineContract<ProposedAction | null>(
  ProposedActionContract.id,
  ProposedActionContract.version,
  (value, path, issues) => {
    if (value === null) return;
    const r = ProposedActionContract.validate(value);
    if (!r.ok) issues.push(...r.issues.map((i) => ({ ...i, path: `${path}${i.path}` })));
  }
);

export function buildWorkflow(): WorkflowDefinition {
  const inspectStep: StepDefinition<IntakeDocumentV1, InspectionV1> = {
    id: "inspect",
    kind: "deterministic",
    input: IntakeDocumentContract,
    output: InspectionContract,
    select: (src) => src.input,
    execute: async (_ctx, document) => inspect(document),
    traceAttributes: (out) => ({ findingCount: out.findings.length, findingRules: [...new Set(out.findings.map((f) => f.rule))] }),
  };

  const extractStep: StepDefinition<IntakeDocumentV1, ExtractionV1> = {
    id: "extract",
    kind: "model",
    input: IntakeDocumentContract,
    output: ExtractionContract,
    select: (src) => src.input,
    execute: async (ctx, document) => {
      const response = await ctx.model(buildExtractionRequest(document));
      return response.value as ExtractionV1;
    },
  };

  const decideStep: StepDefinition<DecisionInputV1, IntakeDecisionV1> = {
    id: "decide",
    kind: "deterministic",
    input: DecisionInputContract,
    output: DecisionContract,
    select: (src) => ({ document: src.input, inspection: src.completed.inspect, extraction: src.completed.extract }),
    execute: async (_ctx, input) => decide(input),
    traceAttributes: (out) => ({ disposition: out.disposition, reasonCodes: out.reasonCodes }),
  };

  const proposeStep: StepDefinition<ProposalInputV1, ProposedAction | null> = {
    id: "propose",
    kind: "proposal",
    input: ProposalInputContract,
    output: NullableProposalContract,
    select: (src) => ({ document: src.input, decision: src.completed.decide }),
    execute: async (ctx, { document, decision }) => {
      if (decision.disposition === "REJECT") return null;
      if (decision.disposition === "MATCH") {
        const lookup = (await ctx.tools.invoke("account-directory", { accountId: document.reference.accountId }, ctx)) as unknown as AccountLookupV1;
        const payload: Json = {
          schemaVersion: 1,
          synthetic: true,
          recordType: "INTAKE_MATCHED",
          documentId: document.documentId,
          accountId: document.reference.accountId,
          accountLabel: lookup.label,
          amountMinor: document.reference.amountMinor,
          currency: document.reference.currency,
        };
        return buildProposal(payload, decision.evidence);
      }
      const payload: Json = {
        schemaVersion: 1,
        synthetic: true,
        recordType: "REVIEW_TICKET",
        documentId: document.documentId,
        reasonCodes: decision.reasonCodes,
      };
      return buildProposal(payload, decision.evidence);
    },
    traceAttributes: (out) => ({ status: out === null ? "NO_ACTION" : "PROPOSED" }),
  };

  return {
    id: WORKFLOW_ID,
    version: WORKFLOW_VERSION,
    steps: [inspectStep, extractStep, decideStep, proposeStep, simulationStep("write")],
    resultStepId: "decide",
  };
}

/** The synthetic account directory behind the read-only lookup tool. */
export function accountDirectoryTool(directory: ReadonlyMap<string, string>): Tool<{ accountId: string }, AccountLookupV1> {
  return {
    name: "account-directory",
    version: 1,
    effect: "read",
    input: AccountLookupInputContract,
    output: AccountLookupContract,
    invoke: async (input) => {
      const label = directory.get(input.accountId) ?? null;
      return { schemaVersion: 1, synthetic: true, accountId: input.accountId, known: label !== null, label };
    },
  };
}
