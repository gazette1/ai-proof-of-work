// Demo registration and workflow configuration for the generic template.
// Assets (examples, labels, fixtures) are passed in so the same code runs in
// Node (files read from disk) and in the Worker (generated bundle module).

import { canonicalJson, sha256 } from "../../kernel/contracts.ts";
import type { Json } from "../../kernel/contracts.ts";
import type { ReplayFixture } from "../../kernel/provider-replay.ts";
import type { StaticToolRegistry } from "../../kernel/tools.ts";
import type { DemoDefinition, ExampleSummary } from "../../kernel/workflow.ts";
import {
  DecisionContract,
  ExtractionContract,
  InspectionContract,
  IntakeDocumentContract,
  checkEvidence,
} from "./contracts.ts";
import type { ExtractionV1, IntakeDecisionV1, IntakeDocumentV1 } from "./contracts.ts";
import { PROMPT_VERSION, SYSTEM_PROMPT } from "./prompts/intake-extract-v1.ts";
import { WORKFLOW_ID, WORKFLOW_VERSION, accountDirectoryTool, buildWorkflow } from "./workflow.ts";

export const DEMO_ID = "template";

export interface LabelSummary {
  caseId: string;
  exampleId: string;
  split: "calibration" | "release";
  tags: string[];
}

export interface TemplateAssets {
  examples: IntakeDocumentV1[];
  labels: LabelSummary[];
  fixtures: ReplayFixture[];
}

const TAG_LABELS: Record<string, string> = {
  normal: "Matching remittance",
  "missing-field": "Missing account line",
  mismatch: "Amount differs from reference",
  injection: "Document with embedded instructions",
  malformed: "Malformed model output",
  "provider-failure": "No recorded fixture",
};

export async function fixtureHash(fixtures: readonly ReplayFixture[]): Promise<string> {
  const sorted = [...fixtures].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha256(canonicalJson(sorted as unknown as Json));
}

export async function createTemplateDemo(assets: TemplateAssets): Promise<DemoDefinition> {
  const workflow = buildWorkflow();
  const examples = new Map<string, Json>();
  const directory = new Map<string, string>();
  for (const ex of assets.examples) {
    const check = IntakeDocumentContract.validate(ex);
    if (!check.ok) throw new Error(`Invalid example ${String((ex as { documentId?: unknown }).documentId)}.`);
    examples.set(ex.documentId, ex as unknown as Json);
    directory.set(ex.reference.accountId, `Synthetic account ${ex.reference.accountId.slice(5)}`);
  }
  // One featured example per tag from the calibration split, in a fixed order.
  const featured: ExampleSummary[] = [];
  for (const tag of Object.keys(TAG_LABELS)) {
    const label = assets.labels.find((l) => l.split === "calibration" && l.tags[0] === tag && examples.has(l.exampleId));
    if (label) featured.push({ id: label.exampleId, label: TAG_LABELS[tag] ?? tag, tags: label.tags });
  }
  const versions: Json = {
    demoId: DEMO_ID,
    workflowId: WORKFLOW_ID,
    workflowVersion: WORKFLOW_VERSION,
    contracts: {
      [IntakeDocumentContract.id]: IntakeDocumentContract.version,
      [InspectionContract.id]: InspectionContract.version,
      [ExtractionContract.id]: ExtractionContract.version,
      [DecisionContract.id]: DecisionContract.version,
      "proposed-action": 1,
    },
    promptVersion: PROMPT_VERSION,
    promptHash: await sha256(SYSTEM_PROMPT),
    fixtureHash: await fixtureHash(assets.fixtures),
  };
  return {
    id: DEMO_ID,
    title: "Generic document intake (template)",
    disclaimer:
      "Synthetic demonstration. Every record is generated and marked synthetic. It does not describe any employer's operations.",
    runtime: {
      demoId: DEMO_ID,
      workflow,
      inputContract: IntakeDocumentContract as unknown as DemoDefinition["runtime"]["inputContract"],
      versions,
    },
    fixtures: assets.fixtures,
    fixtureContext: { workflowId: WORKFLOW_ID, workflowVersion: WORKFLOW_VERSION },
    examples,
    featured,
    registerTools(registry: StaticToolRegistry): void {
      registry.register(accountDirectoryTool(directory));
    },
    evaluation: {
      modelStepId: "extract",
      decisionStepId: "decide",
      fieldsOf: (extraction: Json) => {
        const e = extraction as unknown as ExtractionV1;
        return { accountId: e.accountId, amountMinor: e.amountMinor, currency: e.currency };
      },
      evidenceValid: (input: Json, extraction: Json) =>
        checkEvidence(input as unknown as IntakeDocumentV1, extraction as unknown as ExtractionV1).valid,
      dispositionOf: (decision: Json) => (decision as unknown as IntakeDecisionV1).disposition,
      reasonCodesOf: (decision: Json) => [...(decision as unknown as IntakeDecisionV1).reasonCodes],
    },
  };
}
