// Generic document-intake contracts (spec section 5) and evidence checks.
// Hand-written interfaces with hand-written validators; unknown keys rejected.

import {
  MAX_DOCUMENT_CHARS,
  arr,
  bool,
  defineContract,
  int,
  literal,
  nullable,
  obj,
  oneOf,
  refine,
  str,
} from "../../kernel/contracts.ts";
import type { Contract } from "../../kernel/contracts.ts";
import type { EvidenceReference } from "../../kernel/approvals.ts";
import { EvidenceReferenceCheck } from "../../kernel/approvals.ts";
import type { InjectionFinding } from "../../kernel/policy.ts";

export const DOCUMENT_ID = /^doc_[a-z0-9_-]{1,48}$/;
export const ACCOUNT_ID = /^ACCT-\d{5}$/;
export const MAX_AMOUNT_MINOR = 10_000_000_000;

export interface IntakeDocumentV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  source: {
    kind: "seeded-synthetic" | "public-derived-synthetic";
    generatorSeed: number;
    publicSourceUrl: string | null;
  };
  text: string;
  reference: {
    accountId: string;
    amountMinor: number;
    currency: "USD";
  };
}

export const IntakeDocumentContract: Contract<IntakeDocumentV1> = defineContract<IntakeDocumentV1>(
  "intake-document",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    documentId: str({ min: 5, max: 52, pattern: DOCUMENT_ID }),
    source: obj({
      kind: oneOf(["seeded-synthetic", "public-derived-synthetic"]),
      generatorSeed: int({ min: 0, max: 4_294_967_295 }),
      publicSourceUrl: nullable(str({ min: 8, max: 500, pattern: /^https:\/\// })),
    }),
    text: str({ min: 1, max: MAX_DOCUMENT_CHARS }),
    reference: obj({
      accountId: str({ min: 1, max: 64 }),
      amountMinor: int({ min: 0 }),
      currency: literal("USD"),
    }),
  })
);

export type ExtractedField = "accountId" | "amountMinor" | "currency";

export interface ExtractionEvidence {
  field: ExtractedField;
  start: number;
  end: number;
  quote: string;
}

export interface ExtractionV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  accountId: string | null;
  amountMinor: number | null;
  currency: "USD" | null;
  evidence: ExtractionEvidence[];
}

export const ExtractionContract: Contract<ExtractionV1> = defineContract<ExtractionV1>(
  "intake-extraction",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    documentId: str({ min: 1, max: 64 }),
    accountId: nullable(str({ min: 1, max: 64 })),
    amountMinor: nullable(int({ min: 0 })),
    currency: nullable(literal("USD")),
    evidence: arr(
      refine(
        obj({
          field: oneOf(["accountId", "amountMinor", "currency"]),
          start: int({ min: 0, max: MAX_DOCUMENT_CHARS }),
          end: int({ min: 0, max: MAX_DOCUMENT_CHARS }),
          quote: str({ min: 1, max: 500 }),
        }),
        (value: ExtractionEvidence, path, issues) => {
          if (value.end <= value.start) issues.push({ path, code: "range", message: "end must be greater than start." });
        }
      ),
      { max: 12 }
    ),
  })
);

export interface InspectionV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  flagged: boolean;
  findings: InjectionFinding[];
}

export const InspectionContract: Contract<InspectionV1> = defineContract<InspectionV1>(
  "intake-inspection",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    documentId: str({ min: 1, max: 64 }),
    flagged: bool(),
    findings: arr(
      obj({
        rule: oneOf(["instruction", "role-delimiter", "tool-request", "exfiltration"]),
        start: int({ min: 0 }),
        end: int({ min: 0 }),
        excerpt: str({ min: 1, max: 80 }),
      }),
      { max: 50 }
    ),
  })
);

export type Disposition = "MATCH" | "REVIEW" | "REJECT";
export type ReasonCode = "EXACT_MATCH" | "MISSING_FIELD" | "MISMATCH" | "INVALID_EVIDENCE" | "INJECTION_FLAG";

export interface IntakeDecisionV1 {
  schemaVersion: 1;
  synthetic: true;
  documentId: string;
  disposition: Disposition;
  reasonCodes: ReasonCode[];
  evidence: EvidenceReference[];
}

export const DecisionContract: Contract<IntakeDecisionV1> = defineContract<IntakeDecisionV1>(
  "intake-decision",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    documentId: str({ min: 1, max: 64 }),
    disposition: oneOf(["MATCH", "REVIEW", "REJECT"]),
    reasonCodes: arr(oneOf(["EXACT_MATCH", "MISSING_FIELD", "MISMATCH", "INVALID_EVIDENCE", "INJECTION_FLAG"]), {
      min: 1,
      max: 5,
      unique: true,
    }),
    evidence: arr(EvidenceReferenceCheck, { max: 12 }),
  })
);

export interface DecisionInputV1 {
  document: IntakeDocumentV1;
  inspection: InspectionV1;
  extraction: ExtractionV1;
}

export const DecisionInputContract: Contract<DecisionInputV1> = defineContract<DecisionInputV1>(
  "intake-decision-input",
  1,
  (value, path, issues) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      issues.push({ path, code: "type", message: "Expected an object." });
      return;
    }
    const v = value as Record<string, unknown>;
    for (const key of Object.keys(v)) {
      if (key !== "document" && key !== "inspection" && key !== "extraction") {
        issues.push({ path: `${path}/${key}`, code: "unknown_key", message: "Unknown field." });
      }
    }
    for (const [key, contract] of [
      ["document", IntakeDocumentContract],
      ["inspection", InspectionContract],
      ["extraction", ExtractionContract],
    ] as const) {
      const r = contract.validate(v[key]);
      if (!r.ok) for (const i of r.issues) issues.push({ ...i, path: `${path}/${key}${i.path}` });
    }
  }
);

export interface ProposalInputV1 {
  document: IntakeDocumentV1;
  decision: IntakeDecisionV1;
}

export const ProposalInputContract: Contract<ProposalInputV1> = defineContract<ProposalInputV1>(
  "intake-proposal-input",
  1,
  (value, path, issues) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      issues.push({ path, code: "type", message: "Expected an object." });
      return;
    }
    const v = value as Record<string, unknown>;
    for (const key of Object.keys(v)) {
      if (key !== "document" && key !== "decision") issues.push({ path: `${path}/${key}`, code: "unknown_key", message: "Unknown field." });
    }
    const d = IntakeDocumentContract.validate(v.document);
    if (!d.ok) for (const i of d.issues) issues.push({ ...i, path: `${path}/document${i.path}` });
    const c = DecisionContract.validate(v.decision);
    if (!c.ok) for (const i of c.issues) issues.push({ ...i, path: `${path}/decision${i.path}` });
  }
);

export interface AccountLookupV1 {
  schemaVersion: 1;
  synthetic: true;
  accountId: string;
  known: boolean;
  label: string | null;
}

export const AccountLookupInputContract: Contract<{ accountId: string }> = defineContract<{ accountId: string }>(
  "account-lookup-input",
  1,
  obj({ accountId: str({ min: 1, max: 64 }) })
);

export const AccountLookupContract: Contract<AccountLookupV1> = defineContract<AccountLookupV1>(
  "account-lookup",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    accountId: str({ min: 1, max: 64 }),
    known: bool(),
    label: nullable(str({ min: 1, max: 100 })),
  })
);

// ---------------------------------------------------------------------------
// Evidence validation
// ---------------------------------------------------------------------------

/** Parse the first money amount in a quote into minor units. */
export function parseAmountMinor(quote: string): number | null {
  const m = /(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})\b/.exec(quote);
  if (!m || m[1] === undefined || m[2] === undefined) return null;
  const whole = Number(m[1].replace(/,/g, ""));
  const value = whole * 100 + Number(m[2]);
  return Number.isSafeInteger(value) ? value : null;
}

export interface EvidenceCheck {
  valid: boolean;
  problems: string[];
}

/**
 * Evidence is valid only when it belongs to this document, every offset is in
 * range, every quote equals the text at its offsets, every extracted value has
 * supporting evidence, and each quote supports the extracted value.
 */
export function checkEvidence(document: IntakeDocumentV1, extraction: ExtractionV1): EvidenceCheck {
  const problems: string[] = [];
  const text = document.text;
  if (extraction.documentId !== document.documentId) problems.push("evidence belongs to another document");
  for (const [i, e] of extraction.evidence.entries()) {
    if (e.start < 0 || e.end > text.length || e.start >= e.end) {
      problems.push(`evidence ${i} offsets are out of range`);
      continue;
    }
    if (text.slice(e.start, e.end) !== e.quote) problems.push(`evidence ${i} quote does not match the document`);
    const value = extraction[e.field];
    if (value === null) {
      problems.push(`evidence ${i} cites a field that was not extracted`);
      continue;
    }
    if (e.field === "amountMinor" && parseAmountMinor(e.quote) !== value) problems.push(`evidence ${i} does not support the amount`);
    if ((e.field === "accountId" || e.field === "currency") && !e.quote.includes(String(value))) {
      problems.push(`evidence ${i} does not support ${e.field}`);
    }
  }
  for (const field of ["accountId", "amountMinor", "currency"] as const) {
    if (extraction[field] !== null && !extraction.evidence.some((e) => e.field === field)) {
      problems.push(`${field} has no evidence`);
    }
  }
  return { valid: problems.length === 0, problems };
}

/** Values the domain considers impossible even when the contract accepts them. */
export function impossibleValues(extraction: ExtractionV1): boolean {
  if (extraction.accountId !== null && !ACCOUNT_ID.test(extraction.accountId)) return true;
  if (extraction.amountMinor !== null && extraction.amountMinor > MAX_AMOUNT_MINOR) return true;
  return false;
}
