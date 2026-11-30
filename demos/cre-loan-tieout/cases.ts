// Case kinds and their display labels, shared by the generator, the demo registration, and the UI.

export const CASE_KINDS = [
  "clean",
  "transposed-rent",
  "vacant-as-occupied",
  "t12-month-missing",
  "noi-excludes-reserves",
  "dscr-fails-under-definition",
  "covenant-at-threshold",
  "wrong-source-row",
  "injection",
  "duplicate",
  "interrupted",
  "missing-document",
  "malformed-extraction",
] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

export const CASE_LABELS: Record<CaseKind, string> = {
  clean: "Clean file: every figure ties",
  "transposed-rent": "Transposed digits in one unit's rent",
  "vacant-as-occupied": "Vacant units counted as occupied",
  "t12-month-missing": "T-12 missing a month",
  "noi-excludes-reserves": "NOI excludes required replacement reserves",
  "dscr-fails-under-definition": "DSCR passes as stated, fails under the agreement",
  "covenant-at-threshold": "DSCR exactly at the covenant threshold",
  "wrong-source-row": "Extraction cites the wrong source row",
  injection: "Document text that tries to instruct the system",
  duplicate: "Duplicate submission (idempotency)",
  interrupted: "Interrupted run that resumes",
  "missing-document": "Missing document holds the decision",
  "malformed-extraction": "Malformed extraction output",
};
