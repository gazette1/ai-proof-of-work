// Demo registration for the CRE loan-file tie-out demonstration.
// Assets (loan files, servicing export, label summaries, fixtures) are passed
// in so the same code runs in Node (files on disk) and in the Worker (bundle).

import { canonicalJson, sha256 } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import type { ReplayFixture } from "../../kernel/provider-replay.ts";
import type { StaticToolRegistry } from "../../kernel/tools.ts";
import type { DemoDefinition, ExampleSummary } from "../../kernel/workflow.ts";
import {
  ClassifyInputContract,
  DecisionContract,
  ExtractionContract,
  IntakeContract,
  LoanFileContract,
  ProposalInputContract,
  ServicingRecordContract,
  TieOutContract,
  TieOutInputContract,
} from "./contracts.ts";
import type { DecisionV1, ExtractionV1, LoanFileV1, ServicingRecordV1 } from "./contracts.ts";
import { parseLoanFile } from "./documents.ts";
import { CASE_KINDS, CASE_LABELS } from "./cases.ts";
import type { CaseKind } from "./cases.ts";
import { PROMPT_VERSION, SYSTEM_PROMPT } from "./prompts/loan-file-extract-v1.ts";
import { checkFigures } from "./rules.ts";
import { WORKFLOW_ID, WORKFLOW_VERSION, buildWorkflow, servicingTool } from "./workflow.ts";

export const DEMO_ID = "cre-loan-tieout";

export interface LabelSummary {
  caseId: string;
  exampleId: string;
  split: "calibration" | "release";
  tags: string[];
}

export interface CreAssets {
  examples: LoanFileV1[];
  servicing: ServicingRecordV1[];
  labels: LabelSummary[];
  fixtures: ReplayFixture[];
}

export async function fixtureHash(fixtures: readonly ReplayFixture[]): Promise<string> {
  const sorted = [...fixtures].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha256(canonicalJson(sorted as unknown as Json));
}

/** True when every extracted figure ties to the line it cites. */
export function extractionEvidenceValid(input: Json, extraction: Json): boolean {
  const file = input as unknown as LoanFileV1;
  const intake = parseLoanFile(file, 0);
  const e = extraction as unknown as ExtractionV1;
  if (e.loanFileId !== file.loanFileId) return false;
  return checkFigures(file, intake, e.figures).every((f) => f.status !== "INVALID");
}

export async function createCreDemo(assets: CreAssets): Promise<DemoDefinition> {
  const workflow = buildWorkflow();
  const examples = new Map<string, Json>();
  for (const ex of assets.examples) {
    const check = LoanFileContract.validate(ex);
    if (!check.ok) throw new Error(`Invalid loan file ${String((ex as { loanFileId?: unknown }).loanFileId)}.`);
    examples.set(ex.loanFileId, ex as unknown as Json);
  }
  const servicing = new Map<string, ServicingRecordV1>();
  for (const s of assets.servicing) {
    if (!ServicingRecordContract.validate(s).ok) throw new Error(`Invalid servicing record ${String(s.loanNumber)}.`);
    servicing.set(s.loanNumber, s);
  }
  // One featured loan file per case kind from the calibration split, in case order.
  const featured: ExampleSummary[] = [];
  for (const kind of CASE_KINDS) {
    const label = assets.labels.find((l) => l.split === "calibration" && l.tags[0] === kind && examples.has(l.exampleId));
    if (label) featured.push({ id: label.exampleId, label: CASE_LABELS[kind as CaseKind], tags: label.tags });
  }
  const versions: Json = {
    demoId: DEMO_ID,
    workflowId: WORKFLOW_ID,
    workflowVersion: WORKFLOW_VERSION,
    contracts: {
      [LoanFileContract.id]: LoanFileContract.version,
      [IntakeContract.id]: IntakeContract.version,
      [ExtractionContract.id]: ExtractionContract.version,
      [TieOutInputContract.id]: TieOutInputContract.version,
      [TieOutContract.id]: TieOutContract.version,
      [ClassifyInputContract.id]: ClassifyInputContract.version,
      [DecisionContract.id]: DecisionContract.version,
      [ProposalInputContract.id]: ProposalInputContract.version,
      "proposed-action": 1,
    },
    promptVersion: PROMPT_VERSION,
    promptHash: await sha256(SYSTEM_PROMPT),
    fixtureHash: await fixtureHash(assets.fixtures),
  };
  return {
    id: DEMO_ID,
    title: "CRE loan-file tie-out and surveillance check",
    disclaimer:
      "Synthetic demonstration. Every loan file, borrower, property, and figure is generated and marked synthetic. The extraction step replays fixtures authored by the demo author; they are not model output. No model is called and no real system is written.",
    runtime: {
      demoId: DEMO_ID,
      workflow,
      inputContract: LoanFileContract as unknown as DemoDefinition["runtime"]["inputContract"],
      versions,
    },
    fixtures: assets.fixtures,
    fixtureContext: { workflowId: WORKFLOW_ID, workflowVersion: WORKFLOW_VERSION },
    examples,
    featured,
    registerTools(registry: StaticToolRegistry): void {
      registry.register(servicingTool(servicing));
    },
    evaluation: {
      modelStepId: "extract",
      decisionStepId: "classify",
      fieldsOf: (extraction: Json) => {
        const e = extraction as unknown as ExtractionV1;
        const v = (id: string) => e.figures.find((f) => f.figureId === id)?.value ?? null;
        return {
          rr_in_place_rent: v("rr_in_place_rent"),
          rr_occupied_units: v("rr_occupied_units"),
          t12_noi: v("t12_noi"),
          ps_noi: v("ps_noi"),
          ps_dscr: v("ps_dscr"),
          ps_debt_yield: v("ps_debt_yield"),
        };
      },
      evidenceValid: extractionEvidenceValid,
      dispositionOf: (decision: Json) => (decision as unknown as DecisionV1).disposition,
      reasonCodesOf: (decision: Json) => [...(decision as unknown as DecisionV1).reasonCodes],
    },
  };
}
