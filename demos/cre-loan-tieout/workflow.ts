// Ordered steps for the CRE loan-file tie-out workflow.
// intake -> extract (model-shaped; REPLAY authored fixture) -> tieout -> classify
// -> propose (human approval) -> write (simulated credit file record, approved only)

import type { Json } from "../../kernel/contracts.ts";
import { KernelError, defineContract } from "../../kernel/contracts.ts";
import type { Contract } from "../../kernel/contracts.ts";
import { ProposedActionContract, buildProposal } from "../../kernel/approvals.ts";
import type { ProposedAction } from "../../kernel/approvals.ts";
import type { ModelRequest } from "../../kernel/provider.ts";
import type { Tool } from "../../kernel/tools.ts";
import { simulationStep } from "../../kernel/workflow.ts";
import type { StepDefinition, WorkflowDefinition } from "../../kernel/workflow.ts";
import {
  ClassifyInputContract,
  DecisionContract,
  ExtractionContract,
  IntakeContract,
  LoanFileContract,
  ProposalInputContract,
  ServicingLookupContract,
  ServicingLookupInputContract,
  TieOutContract,
  TieOutInputContract,
} from "./contracts.ts";
import type {
  ClassifyInputV1,
  DecisionV1,
  ExtractionV1,
  IntakeV1,
  LoanFileV1,
  ProposalInputV1,
  ServicingLookupInput,
  ServicingLookupV1,
  ServicingRecordV1,
  TieOutInputV1,
  TieOutV1,
} from "./contracts.ts";
import { parseLoanFile, sectionText, sections } from "./documents.ts";
import { PROMPT_VERSION, SYSTEM_PROMPT } from "./prompts/loan-file-extract-v1.ts";
import { classify, tieOut } from "./rules.ts";

export const WORKFLOW_ID = "cre-loan-tieout";
export const WORKFLOW_VERSION = 1;
export const MODEL_SLOT = "loan-file-extractor-v1";
export const MAX_OUTPUT_TOKENS = 1024;
export const SERVICING_TOOL = "servicing-export";

/** One model document per received section, in file order. */
export function buildExtractionRequest(file: LoanFileV1): ModelRequest {
  const received = new Set(file.manifest.filter((m) => m.received).map((m) => m.documentId));
  const docs = sections(file.text)
    .sections.filter((s) => received.has(s.documentId))
    .map((s) => ({ id: s.documentId, text: sectionText(file.text, s), trust: "untrusted" as const }));
  return {
    promptVersion: PROMPT_VERSION,
    modelSlot: MODEL_SLOT,
    system: SYSTEM_PROMPT,
    documents: docs,
    outputContractId: ExtractionContract.id,
    outputContractVersion: ExtractionContract.version,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  };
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

/** The credit file record the approver is asked to permit. */
export function creditFilePayload(file: LoanFileV1, tie: TieOutV1, decision: DecisionV1): Json {
  const status = decision.disposition === "RELEASE" ? "RELEASED_TO_CREDIT_COMMITTEE" : decision.disposition === "HOLD" ? "HELD_MISSING_DOCUMENT" : "RETURNED_WITH_EXCEPTIONS";
  const tally = { ties: 0, differs: 0, notComputed: 0 };
  for (const c of tie.checks) {
    if (c.status === "TIES") tally.ties += 1;
    else if (c.status === "DIFFERS") tally.differs += 1;
    else tally.notComputed += 1;
  }
  return {
    schemaVersion: 1,
    synthetic: true,
    recordType: "CREDIT_FILE_RECORD",
    system: "simulated-credit-file",
    loanNumber: file.loan.loanNumber,
    loanFileId: file.loanFileId,
    borrower: file.loan.borrower,
    propertyName: file.loan.propertyName,
    reviewType: file.loan.reviewType,
    asOfDate: file.loan.asOfDate,
    action: decision.proposedAction,
    packageStatus: status,
    summary: decision.summary,
    covenants: tie.covenants.map((c) => ({
      covenant: c.covenantId,
      minimum: c.threshold?.display ?? null,
      stated: c.stated?.display ?? null,
      underAgreement: c.defined?.display ?? null,
      result: c.definedResult,
    })),
    exceptionCounts: decision.counts,
    exceptions: decision.exceptions.map((e) => ({
      code: e.code,
      severity: e.severity,
      reason: e.reason,
      rows: [...new Set(e.citations.map((c) => c.locator))],
    })),
    tieOut: tally,
  };
}

export function buildWorkflow(): WorkflowDefinition {
  const intakeStep: StepDefinition<LoanFileV1, IntakeV1> = {
    id: "intake",
    kind: "deterministic",
    input: LoanFileContract,
    output: IntakeContract,
    select: (src) => src.input,
    execute: async (ctx, file) => parseLoanFile(file, ctx.now()),
    traceAttributes: (out) => ({
      status: out.missingDocuments.length > 0 ? "DOCUMENT_MISSING" : out.issues.length > 0 ? "ISSUES_FOUND" : "VALID",
      findingCount: out.injection.findings.length,
      findingRules: [...new Set(out.injection.findings.map((f) => f.rule))],
    }),
  };

  const extractStep: StepDefinition<LoanFileV1, ExtractionV1> = {
    id: "extract",
    kind: "model",
    input: LoanFileContract,
    output: ExtractionContract,
    select: (src) => src.input,
    execute: async (ctx, file) => {
      const response = await ctx.model(buildExtractionRequest(file));
      return response.value as ExtractionV1;
    },
  };

  const tieoutStep: StepDefinition<TieOutInputV1, TieOutV1> = {
    id: "tieout",
    kind: "deterministic",
    input: TieOutInputContract,
    output: TieOutContract,
    select: (src) => ({ loanFile: src.input, intake: src.completed.intake, extraction: src.completed.extract }),
    execute: async (ctx, { loanFile, intake, extraction }) => {
      const fault = loanFile.faultInjection;
      const lookup = (await ctx.tools.invoke(
        SERVICING_TOOL,
        { loanNumber: loanFile.loan.loanNumber, availableAfter: fault ? intake.receivedAt + fault.durationMs : null },
        ctx
      )) as unknown as ServicingLookupV1;
      return tieOut(loanFile, intake, extraction.figures, {
        found: lookup.found,
        outstandingPrincipalCents: lookup.outstandingPrincipalCents,
        scheduledPaymentCents: lookup.scheduledPaymentCents,
        asOfDate: lookup.asOfDate,
      });
    },
    traceAttributes: (out) => ({ status: `${out.checks.filter((c) => c.status === "DIFFERS").length} of ${out.checks.length} checks differ` }),
  };

  const classifyStep: StepDefinition<ClassifyInputV1, DecisionV1> = {
    id: "classify",
    kind: "deterministic",
    input: ClassifyInputContract,
    output: DecisionContract,
    select: (src) => ({ loanFile: src.input, intake: src.completed.intake, extraction: src.completed.extract, tieout: src.completed.tieout }),
    execute: async (_ctx, { loanFile, intake, extraction, tieout }) => classify(loanFile, intake, extraction.loanFileId, tieout),
    traceAttributes: (out) => ({ disposition: out.disposition, reasonCodes: out.reasonCodes }),
  };

  const proposeStep: StepDefinition<ProposalInputV1, ProposedAction | null> = {
    id: "propose",
    kind: "proposal",
    input: ProposalInputContract,
    output: NullableProposalContract,
    select: (src) => ({ loanFile: src.input, tieout: src.completed.tieout, decision: src.completed.classify }),
    execute: async (_ctx, { loanFile, tieout, decision }) => buildProposal(creditFilePayload(loanFile, tieout, decision), decision.evidence),
    traceAttributes: () => ({ status: "PROPOSED" }),
  };

  return {
    id: WORKFLOW_ID,
    version: WORKFLOW_VERSION,
    steps: [intakeStep, extractStep, tieoutStep, classifyStep, proposeStep, simulationStep("write")],
    resultStepId: "classify",
  };
}

/**
 * The simulated servicing export: read-only lookups of outstanding principal
 * and scheduled payment. `availableAfter` lets one declared synthetic file
 * simulate an outage so the recovery path can be shown; no other file sets it.
 */
export function servicingTool(records: ReadonlyMap<string, ServicingRecordV1>): Tool<ServicingLookupInput, ServicingLookupV1> {
  return {
    name: SERVICING_TOOL,
    version: 1,
    effect: "read",
    input: ServicingLookupInputContract,
    output: ServicingLookupContract,
    invoke: async (input, ctx) => {
      if (input.availableAfter !== null && ctx.now() < input.availableAfter) {
        throw new KernelError(
          "SERVICING_EXPORT_UNAVAILABLE",
          "The simulated servicing export did not respond (declared synthetic outage). Completed steps are saved; resume after the outage window.",
          503,
          true
        );
      }
      const r = records.get(input.loanNumber) ?? null;
      return {
        schemaVersion: 1,
        synthetic: true,
        loanNumber: input.loanNumber,
        found: r !== null,
        asOfDate: r?.asOfDate ?? null,
        outstandingPrincipalCents: r?.outstandingPrincipalCents ?? null,
        scheduledPaymentCents: r?.scheduledPaymentCents ?? null,
        system: "simulated-servicing-export",
      };
    },
  };
}
