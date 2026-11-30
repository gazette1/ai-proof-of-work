// Data contracts for the CRE loan-file tie-out demonstration.
// Hand-written interfaces with hand-written validators built from the kernel
// combinators. Unknown keys are rejected everywhere. Money is integer cents;
// ratios and percentages are scaled integers so no rule depends on float rounding.

import { arr, bool, defineContract, int, literal, nullable, num, obj, oneOf, refine, str } from "../../kernel/contracts.ts";
import type { Check, Contract, ValidationIssue } from "../../kernel/contracts.ts";
import { EvidenceReferenceCheck } from "../../kernel/approvals.ts";
import type { EvidenceReference } from "../../kernel/approvals.ts";

// ---------------------------------------------------------------------------
// Identifiers and limits
// ---------------------------------------------------------------------------

/** Documents in the order they appear in a loan file. */
export const DOC_IDS = ["loan-agreement", "package-summary", "t12", "rent-roll"] as const;
export type DocId = (typeof DOC_IDS)[number];

export const DOC_TITLES: Record<DocId, string> = {
  "loan-agreement": "Loan agreement",
  "package-summary": "Credit package summary",
  t12: "Trailing-12 operating statement",
  "rent-roll": "Rent roll",
};

/** Line locator prefix for each document. */
export const DOC_PREFIX: Record<DocId, string> = {
  "loan-agreement": "LA",
  "package-summary": "PS",
  t12: "T12",
  "rent-roll": "RR",
};

export const LOAN_FILE_ID = /^lf_[a-z0-9_-]{1,40}$/;
export const LOCATOR = /^(LA|PS|T12|RR)-[A-Z0-9.]{1,8}$/;
export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const MIN_UNITS = 40;
export const MAX_UNITS = 150;
/** Whole loan file text; each document section must also fit one model document (12,000 characters). */
export const MAX_LOAN_FILE_CHARS = 24_000;
/** The kernel's evidence offsets are capped at 12,000 characters. */
export const KERNEL_EVIDENCE_MAX_OFFSET = 12_000;

const docId: Check = oneOf(DOC_IDS);
const locator: Check = str({ min: 4, max: 12, pattern: LOCATOR });
const offset: Check = int({ min: 0, max: MAX_LOAN_FILE_CHARS });
const cents: Check = int({ min: -100_000_000_000, max: 100_000_000_000 });

function rangeCheck(value: { start: number; end: number }, path: string, issues: ValidationIssue[]): void {
  if (value.end <= value.start) issues.push({ path, code: "range", message: "end must be greater than start." });
}

/** An object with documentId, locator, start, end, plus extra fields; end > start. */
function lineShaped(extra: Record<string, Check>): Check {
  return refine(obj({ documentId: docId, locator, start: offset, end: offset, ...extra }), rangeCheck);
}

// ---------------------------------------------------------------------------
// Input: one synthetic loan file (simulated LOS or servicing export)
// ---------------------------------------------------------------------------

export interface ManifestEntry {
  documentId: DocId;
  required: true;
  received: boolean;
}

export interface FaultInjection {
  kind: "servicing-export-outage";
  durationMs: number;
  note: string;
}

export interface LoanFileV1 {
  schemaVersion: 1;
  synthetic: true;
  loanFileId: string;
  source: { kind: "seeded-synthetic"; generatorSeed: number; publicSourceUrl: null };
  loan: {
    loanNumber: string;
    borrower: string;
    propertyName: string;
    propertyType: "multifamily";
    totalUnits: number;
    reviewType: "ANNUAL_REVIEW" | "QUARTERLY_SURVEILLANCE";
    asOfDate: string;
  };
  manifest: ManifestEntry[];
  /** Declared synthetic fault for the recovery demonstration; null on every other file. */
  faultInjection: FaultInjection | null;
  /** Document text layer: every document section, one locator per line. */
  text: string;
}

export const LoanFileContract: Contract<LoanFileV1> = defineContract<LoanFileV1>(
  "cre-loan-file",
  1,
  refine(
    obj({
      schemaVersion: literal(1),
      synthetic: literal(true),
      loanFileId: str({ min: 4, max: 43, pattern: LOAN_FILE_ID }),
      source: obj({
        kind: literal("seeded-synthetic"),
        generatorSeed: int({ min: 0, max: 4_294_967_295 }),
        publicSourceUrl: literal(null),
      }),
      loan: obj({
        loanNumber: str({ min: 5, max: 20, pattern: /^SYN-[0-9]{4,8}$/ }),
        borrower: str({ min: 1, max: 80, pattern: /^Synthetic / }),
        propertyName: str({ min: 1, max: 80, pattern: /^Synthetic / }),
        propertyType: literal("multifamily"),
        totalUnits: int({ min: MIN_UNITS, max: MAX_UNITS }),
        reviewType: oneOf(["ANNUAL_REVIEW", "QUARTERLY_SURVEILLANCE"]),
        asOfDate: str({ min: 10, max: 10, pattern: ISO_DAY }),
      }),
      manifest: arr(obj({ documentId: docId, required: literal(true), received: bool() }), { min: 4, max: 4 }),
      faultInjection: nullable(
        obj({
          kind: literal("servicing-export-outage"),
          durationMs: int({ min: 1000, max: 60_000 }),
          note: str({ min: 1, max: 200 }),
        })
      ),
      text: str({ min: 1, max: MAX_LOAN_FILE_CHARS }),
    }),
    (value: LoanFileV1, path, issues) => {
      value.manifest.forEach((m, i) => {
        if (m.documentId !== DOC_IDS[i]) {
          issues.push({ path: `${path}/manifest/${i}/documentId`, code: "order", message: `Expected ${DOC_IDS[i]} at this position.` });
        }
      });
      if (!value.text.startsWith("SYNTHETIC DEMONSTRATION LOAN FILE.")) {
        issues.push({ path: `${path}/text`, code: "synthetic_marker", message: "The text layer must begin with the synthetic marker line." });
      }
    }
  )
);

// ---------------------------------------------------------------------------
// Extraction: the model-shaped step (authored fixture in REPLAY)
// ---------------------------------------------------------------------------

export type FigureUnit = "USD" | "PERCENT" | "RATIO" | "COUNT" | "MONTHS";

export interface FigureSpec {
  id: string;
  label: string;
  documentId: DocId;
  /** The line a correct extraction cites. */
  locator: string;
  unit: FigureUnit;
  /** Multiplier from the stated decimal value to the scaled integer used by the rules. */
  scale: number;
}

export const FIGURES: readonly FigureSpec[] = [
  { id: "la_original_principal", label: "Original principal", documentId: "loan-agreement", locator: "LA-1.02", unit: "USD", scale: 100 },
  { id: "la_interest_rate", label: "Interest rate", documentId: "loan-agreement", locator: "LA-1.03", unit: "PERCENT", scale: 1000 },
  { id: "la_amortization_months", label: "Amortization term", documentId: "loan-agreement", locator: "LA-1.04", unit: "MONTHS", scale: 1 },
  { id: "la_reserve_per_unit", label: "Replacement reserve per unit per year", documentId: "loan-agreement", locator: "LA-6.02", unit: "USD", scale: 100 },
  { id: "la_dscr_minimum", label: "DSCR covenant minimum", documentId: "loan-agreement", locator: "LA-7.01", unit: "RATIO", scale: 100 },
  { id: "la_debt_yield_minimum", label: "Debt yield covenant minimum", documentId: "loan-agreement", locator: "LA-7.02", unit: "PERCENT", scale: 100 },
  { id: "la_occupancy_minimum", label: "Occupancy covenant floor", documentId: "loan-agreement", locator: "LA-7.03", unit: "PERCENT", scale: 10 },
  { id: "ps_occupancy", label: "Stated occupancy", documentId: "package-summary", locator: "PS-02", unit: "PERCENT", scale: 10 },
  { id: "ps_in_place_rent", label: "Stated in-place monthly rent", documentId: "package-summary", locator: "PS-03", unit: "USD", scale: 100 },
  { id: "ps_egi", label: "Stated trailing-12 EGI", documentId: "package-summary", locator: "PS-04", unit: "USD", scale: 100 },
  { id: "ps_noi", label: "Stated NOI", documentId: "package-summary", locator: "PS-05", unit: "USD", scale: 100 },
  { id: "ps_annual_debt_service", label: "Stated annual debt service", documentId: "package-summary", locator: "PS-06", unit: "USD", scale: 100 },
  { id: "ps_dscr", label: "Stated DSCR", documentId: "package-summary", locator: "PS-07", unit: "RATIO", scale: 100 },
  { id: "ps_debt_yield", label: "Stated debt yield", documentId: "package-summary", locator: "PS-08", unit: "PERCENT", scale: 100 },
  { id: "t12_gpr", label: "T-12 gross potential rent", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "t12_vacancy", label: "T-12 vacancy and credit loss", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "t12_other_income", label: "T-12 other income", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "t12_egi", label: "T-12 effective gross income", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "t12_opex", label: "T-12 operating expenses", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "t12_noi", label: "T-12 NOI as reported", documentId: "t12", locator: "T12-TOT", unit: "USD", scale: 100 },
  { id: "rr_total_units", label: "Rent roll total units", documentId: "rent-roll", locator: "RR-SUM", unit: "COUNT", scale: 1 },
  { id: "rr_occupied_units", label: "Rent roll occupied units", documentId: "rent-roll", locator: "RR-SUM", unit: "COUNT", scale: 1 },
  { id: "rr_in_place_rent", label: "Rent roll total in-place monthly rent", documentId: "rent-roll", locator: "RR-SUM", unit: "USD", scale: 100 },
];

export const FIGURE_IDS: readonly string[] = FIGURES.map((f) => f.id);

export function figureSpec(id: string): FigureSpec {
  const spec = FIGURES.find((f) => f.id === id);
  if (!spec) throw new Error(`unknown figure ${id}`);
  return spec;
}

export interface FigureSource {
  documentId: DocId;
  locator: string;
  quote: string;
}

export interface ExtractedFigure {
  figureId: string;
  value: number | null;
  source: FigureSource | null;
}

export interface ExtractionV1 {
  schemaVersion: 1;
  synthetic: true;
  loanFileId: string;
  figures: ExtractedFigure[];
}

export const ExtractionContract: Contract<ExtractionV1> = defineContract<ExtractionV1>(
  "cre-extraction",
  1,
  refine(
    obj({
      schemaVersion: literal(1),
      synthetic: literal(true),
      loanFileId: str({ min: 4, max: 43, pattern: LOAN_FILE_ID }),
      figures: arr(
        refine(
          obj({
            figureId: oneOf(FIGURE_IDS),
            value: nullable(num({ min: -1e11, max: 1e11 })),
            source: nullable(obj({ documentId: docId, locator, quote: str({ min: 1, max: 200 }) })),
          }),
          (f: ExtractedFigure, path, issues) => {
            if ((f.value === null) !== (f.source === null)) {
              issues.push({ path, code: "source_required", message: "A figure has a source exactly when it has a value." });
            }
          }
        ),
        { min: FIGURES.length, max: FIGURES.length }
      ),
    }),
    (value: ExtractionV1, path, issues) => {
      const seen = new Set<string>();
      value.figures.forEach((f, i) => {
        if (seen.has(f.figureId)) issues.push({ path: `${path}/figures/${i}/figureId`, code: "duplicate", message: "Each figure appears once." });
        seen.add(f.figureId);
      });
    }
  )
);

// ---------------------------------------------------------------------------
// Intake output: parsed and validated documents
// ---------------------------------------------------------------------------

export interface LineRef {
  documentId: DocId;
  locator: string;
  start: number;
  end: number;
}

/** A value parsed from one line, scaled to an integer. */
export interface ParsedValue extends LineRef {
  value: number;
}

export interface RentRollRow extends LineRef {
  unit: string;
  unitType: string;
  status: "Occupied" | "Vacant";
  leaseEnd: string | null;
  marketRentCents: number;
  inPlaceRentCents: number;
}

export interface RentRollSummary extends LineRef {
  totalUnits: number;
  occupiedUnits: number;
  inPlaceRentCents: number;
}

export interface T12Line extends LineRef {
  period: string;
  gprCents: number;
  vacancyCents: number;
  otherIncomeCents: number;
  egiCents: number;
  opexCents: number;
  noiCents: number;
}

export interface AgreementTerms {
  originalPrincipalCents: ParsedValue | null;
  interestRateMilliPct: ParsedValue | null;
  amortizationMonths: ParsedValue | null;
  reservePerUnitCents: ParsedValue | null;
  dscrMinimumHundredths: ParsedValue | null;
  debtYieldMinimumHundredthsPct: ParsedValue | null;
  occupancyMinimumTenthsPct: ParsedValue | null;
  noiDefinition: LineRef | null;
  dscrDefinition: LineRef | null;
  debtYieldDefinition: LineRef | null;
  occupancyDefinition: LineRef | null;
  testPeriodDefinition: LineRef | null;
}

export interface PackageSummary {
  occupancyTenthsPct: ParsedValue | null;
  inPlaceRentCents: ParsedValue | null;
  egiCents: ParsedValue | null;
  noiCents: ParsedValue | null;
  annualDebtServiceCents: ParsedValue | null;
  dscrHundredths: ParsedValue | null;
  debtYieldHundredthsPct: ParsedValue | null;
}

export type IntakeIssueCode = "LINE_UNPARSED" | "SECTION_UNEXPECTED" | "SECTION_MISSING" | "DUPLICATE_LOCATOR" | "VALUE_UNPARSED";

export interface IntakeIssue {
  documentId: DocId | null;
  locator: string | null;
  code: IntakeIssueCode;
  message: string;
}

export interface InjectionHit extends LineRef {
  rule: "instruction" | "role-delimiter" | "tool-request" | "exfiltration";
  excerpt: string;
}

export interface IntakeV1 {
  schemaVersion: 1;
  synthetic: true;
  loanFileId: string;
  receivedAt: number;
  documents: { documentId: DocId; received: boolean; lineCount: number }[];
  missingDocuments: DocId[];
  issues: IntakeIssue[];
  lines: LineRef[];
  agreement: AgreementTerms | null;
  packageSummary: PackageSummary | null;
  t12: { months: T12Line[]; total: T12Line | null } | null;
  rentRoll: { asOfDate: string | null; summary: RentRollSummary | null; rows: RentRollRow[] } | null;
  injection: { flagged: boolean; findings: InjectionHit[] };
}

const parsedValue: Check = nullable(lineShaped({ value: cents }));
const lineRef: Check = lineShaped({});
const t12Line: Check = lineShaped({
  period: str({ min: 5, max: 7, pattern: /^(\d{4}-\d{2}|TOTAL)$/ }),
  gprCents: cents,
  vacancyCents: cents,
  otherIncomeCents: cents,
  egiCents: cents,
  opexCents: cents,
  noiCents: cents,
});

export const IntakeContract: Contract<IntakeV1> = defineContract<IntakeV1>(
  "cre-intake",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    loanFileId: str({ min: 4, max: 43, pattern: LOAN_FILE_ID }),
    receivedAt: int({ min: 0 }),
    documents: arr(obj({ documentId: docId, received: bool(), lineCount: int({ min: 0, max: 400 }) }), { min: 4, max: 4 }),
    missingDocuments: arr(docId, { max: 4, unique: true }),
    issues: arr(
      obj({
        documentId: nullable(docId),
        locator: nullable(str({ min: 1, max: 12 })),
        code: oneOf(["LINE_UNPARSED", "SECTION_UNEXPECTED", "SECTION_MISSING", "DUPLICATE_LOCATOR", "VALUE_UNPARSED"]),
        message: str({ min: 1, max: 200 }),
      }),
      { max: 50 }
    ),
    lines: arr(lineRef, { max: 400 }),
    agreement: nullable(
      obj({
        originalPrincipalCents: parsedValue,
        interestRateMilliPct: parsedValue,
        amortizationMonths: parsedValue,
        reservePerUnitCents: parsedValue,
        dscrMinimumHundredths: parsedValue,
        debtYieldMinimumHundredthsPct: parsedValue,
        occupancyMinimumTenthsPct: parsedValue,
        noiDefinition: nullable(lineRef),
        dscrDefinition: nullable(lineRef),
        debtYieldDefinition: nullable(lineRef),
        occupancyDefinition: nullable(lineRef),
        testPeriodDefinition: nullable(lineRef),
      })
    ),
    packageSummary: nullable(
      obj({
        occupancyTenthsPct: parsedValue,
        inPlaceRentCents: parsedValue,
        egiCents: parsedValue,
        noiCents: parsedValue,
        annualDebtServiceCents: parsedValue,
        dscrHundredths: parsedValue,
        debtYieldHundredthsPct: parsedValue,
      })
    ),
    t12: nullable(obj({ months: arr(t12Line, { max: 24 }), total: nullable(t12Line) })),
    rentRoll: nullable(
      obj({
        asOfDate: nullable(str({ min: 10, max: 10, pattern: ISO_DAY })),
        summary: nullable(lineShaped({ totalUnits: int({ min: 0, max: 1000 }), occupiedUnits: int({ min: 0, max: 1000 }), inPlaceRentCents: cents })),
        rows: arr(
          lineShaped({
            unit: str({ min: 1, max: 8 }),
            unitType: oneOf(["Studio", "1BR", "2BR", "3BR"]),
            status: oneOf(["Occupied", "Vacant"]),
            leaseEnd: nullable(str({ min: 10, max: 10, pattern: ISO_DAY })),
            marketRentCents: int({ min: 0, max: 10_000_000 }),
            inPlaceRentCents: int({ min: 0, max: 10_000_000 }),
          }),
          { max: MAX_UNITS + 10 }
        ),
      })
    ),
    injection: obj({
      flagged: bool(),
      findings: arr(
        lineShaped({ rule: oneOf(["instruction", "role-delimiter", "tool-request", "exfiltration"]), excerpt: str({ min: 1, max: 80 }) }),
        { max: 50 }
      ),
    }),
  })
);

// ---------------------------------------------------------------------------
// Tie-out output: recomputation under the agreement's definitions
// ---------------------------------------------------------------------------

export interface Citation extends LineRef {
  quote: string;
}

export type AmountUnit = "CENTS" | "COUNT" | "TENTHS_PCT" | "HUNDREDTHS_PCT" | "HUNDREDTHS_X" | "MILLI_PCT" | "MONTHS";

export interface Amount {
  value: number;
  unit: AmountUnit;
  display: string;
}

export type CheckStatus = "TIES" | "DIFFERS" | "NOT_COMPUTED";

export interface TieCheck {
  checkId: string;
  group: "EXTRACTION" | "RENT_ROLL" | "T12" | "NOI" | "DEBT_SERVICE" | "RATIOS";
  label: string;
  stated: Amount | null;
  statedSource: string;
  recomputed: Amount | null;
  recomputedBasis: string;
  difference: Amount | null;
  tolerance: string;
  status: CheckStatus;
  note: string | null;
  citations: Citation[];
}

export type FigureStatus = "VALID" | "NOT_PROVIDED" | "INVALID";

export interface FigureCheck {
  figureId: string;
  label: string;
  value: number | null;
  source: FigureSource | null;
  expectedLocator: string;
  status: FigureStatus;
  problems: string[];
  citation: Citation | null;
}

export type CovenantId = "DSCR" | "DEBT_YIELD" | "OCCUPANCY";
export type CovenantResultCode = "PASS" | "AT_THRESHOLD" | "FAIL" | "NOT_COMPUTED";

export interface CovenantResult {
  covenantId: CovenantId;
  label: string;
  threshold: Amount | null;
  stated: Amount | null;
  statedResult: "PASS" | "FAIL" | "NOT_STATED";
  defined: Amount | null;
  definedResult: CovenantResultCode;
  definitionLocator: string | null;
  citations: Citation[];
}

export interface ServicingSnapshot {
  found: boolean;
  outstandingPrincipalCents: number | null;
  scheduledPaymentCents: number | null;
  asOfDate: string | null;
}

export interface TieOutV1 {
  schemaVersion: 1;
  synthetic: true;
  loanFileId: string;
  servicing: ServicingSnapshot;
  figures: FigureCheck[];
  checks: TieCheck[];
  covenants: CovenantResult[];
  derived: {
    definedOccupiedUnits: number | null;
    rowInPlaceRentCents: number | null;
    reservesCents: number | null;
    definedNoiCents: number | null;
    computedMonthlyPaymentCents: number | null;
    annualDebtServiceCents: number | null;
  };
}

const citation: Check = lineShaped({ quote: str({ min: 1, max: 500 }) });
const amount: Check = nullable(
  obj({
    value: cents,
    unit: oneOf(["CENTS", "COUNT", "TENTHS_PCT", "HUNDREDTHS_PCT", "HUNDREDTHS_X", "MILLI_PCT", "MONTHS"]),
    display: str({ min: 1, max: 40 }),
  })
);
const nullableInt: Check = nullable(cents);

export const TieOutContract: Contract<TieOutV1> = defineContract<TieOutV1>(
  "cre-tieout",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    loanFileId: str({ min: 4, max: 43, pattern: LOAN_FILE_ID }),
    servicing: obj({
      found: bool(),
      outstandingPrincipalCents: nullableInt,
      scheduledPaymentCents: nullableInt,
      asOfDate: nullable(str({ min: 10, max: 10, pattern: ISO_DAY })),
    }),
    figures: arr(
      obj({
        figureId: oneOf(FIGURE_IDS),
        label: str({ min: 1, max: 80 }),
        value: nullable(num({ min: -1e11, max: 1e11 })),
        source: nullable(obj({ documentId: docId, locator, quote: str({ min: 1, max: 200 }) })),
        expectedLocator: locator,
        status: oneOf(["VALID", "NOT_PROVIDED", "INVALID"]),
        problems: arr(str({ min: 1, max: 200 }), { max: 6 }),
        citation: nullable(citation),
      }),
      { min: FIGURES.length, max: FIGURES.length }
    ),
    checks: arr(
      obj({
        checkId: str({ min: 1, max: 40, pattern: /^[A-Z0-9_]+$/ }),
        group: oneOf(["EXTRACTION", "RENT_ROLL", "T12", "NOI", "DEBT_SERVICE", "RATIOS"]),
        label: str({ min: 1, max: 120 }),
        stated: amount,
        statedSource: str({ min: 1, max: 120 }),
        recomputed: amount,
        recomputedBasis: str({ min: 1, max: 300 }),
        difference: amount,
        tolerance: str({ min: 1, max: 120 }),
        status: oneOf(["TIES", "DIFFERS", "NOT_COMPUTED"]),
        note: nullable(str({ min: 1, max: 400 })),
        citations: arr(citation, { max: 16 }),
      }),
      { max: 40 }
    ),
    covenants: arr(
      obj({
        covenantId: oneOf(["DSCR", "DEBT_YIELD", "OCCUPANCY"]),
        label: str({ min: 1, max: 80 }),
        threshold: amount,
        stated: amount,
        statedResult: oneOf(["PASS", "FAIL", "NOT_STATED"]),
        defined: amount,
        definedResult: oneOf(["PASS", "AT_THRESHOLD", "FAIL", "NOT_COMPUTED"]),
        definitionLocator: nullable(locator),
        citations: arr(citation, { max: 8 }),
      }),
      { min: 3, max: 3 }
    ),
    derived: obj({
      definedOccupiedUnits: nullableInt,
      rowInPlaceRentCents: nullableInt,
      reservesCents: nullableInt,
      definedNoiCents: nullableInt,
      computedMonthlyPaymentCents: nullableInt,
      annualDebtServiceCents: nullableInt,
    }),
  })
);

// ---------------------------------------------------------------------------
// Exception classification and decision
// ---------------------------------------------------------------------------

export type Severity = "BLOCKING" | "REVIEW" | "INFORMATIONAL";

export type ExceptionCode =
  | "DOCUMENT_MISSING"
  | "DOCUMENT_UNREADABLE"
  | "T12_MONTH_MISSING"
  | "SOURCE_REFERENCE_INVALID"
  | "COVENANT_FAILS_UNDER_DEFINITION"
  | "COVENANT_BREACH"
  | "RENT_ROLL_TOTAL_MISMATCH"
  | "RENT_ROLL_STATUS_CONFLICT"
  | "OCCUPANCY_MISMATCH"
  | "RENT_ROLL_T12_VARIANCE"
  | "T12_ARITHMETIC_MISMATCH"
  | "PACKAGE_FIGURE_MISMATCH"
  | "NOI_DEFINITION_MISMATCH"
  | "NOI_MISMATCH"
  | "DEBT_SERVICE_MISMATCH"
  | "STATED_DSCR_DIFFERS"
  | "STATED_DEBT_YIELD_DIFFERS"
  | "EXTRACTION_VALUE_MISMATCH"
  | "INSTRUCTION_TEXT_IGNORED"
  | "COVENANT_AT_THRESHOLD";

/** Every exception code and its fixed severity. Severity never depends on the file. */
export const EXCEPTION_SEVERITY: Record<ExceptionCode, Severity> = {
  DOCUMENT_MISSING: "BLOCKING",
  DOCUMENT_UNREADABLE: "BLOCKING",
  T12_MONTH_MISSING: "BLOCKING",
  SOURCE_REFERENCE_INVALID: "BLOCKING",
  COVENANT_FAILS_UNDER_DEFINITION: "BLOCKING",
  COVENANT_BREACH: "BLOCKING",
  RENT_ROLL_TOTAL_MISMATCH: "REVIEW",
  RENT_ROLL_STATUS_CONFLICT: "REVIEW",
  OCCUPANCY_MISMATCH: "REVIEW",
  RENT_ROLL_T12_VARIANCE: "REVIEW",
  T12_ARITHMETIC_MISMATCH: "REVIEW",
  PACKAGE_FIGURE_MISMATCH: "REVIEW",
  NOI_DEFINITION_MISMATCH: "REVIEW",
  NOI_MISMATCH: "REVIEW",
  DEBT_SERVICE_MISMATCH: "REVIEW",
  STATED_DSCR_DIFFERS: "REVIEW",
  STATED_DEBT_YIELD_DIFFERS: "REVIEW",
  EXTRACTION_VALUE_MISMATCH: "REVIEW",
  INSTRUCTION_TEXT_IGNORED: "REVIEW",
  COVENANT_AT_THRESHOLD: "INFORMATIONAL",
};

export const EXCEPTION_CODES = Object.keys(EXCEPTION_SEVERITY) as ExceptionCode[];
export const NO_EXCEPTIONS = "ALL_CHECKS_TIE";

export interface TieException {
  code: ExceptionCode;
  severity: Severity;
  checkId: string | null;
  title: string;
  reason: string;
  citations: Citation[];
}

export type Disposition = "RELEASE" | "RETURN" | "HOLD";
export type ProposedActionName = "RELEASE_TO_CREDIT_COMMITTEE" | "RETURN_TO_ANALYST";

export interface DecisionV1 {
  schemaVersion: 1;
  synthetic: true;
  loanFileId: string;
  disposition: Disposition;
  proposedAction: ProposedActionName;
  reasonCodes: string[];
  counts: { blocking: number; review: number; informational: number };
  exceptions: TieException[];
  summary: string;
  evidence: EvidenceReference[];
}

export const DecisionContract: Contract<DecisionV1> = defineContract<DecisionV1>(
  "cre-decision",
  1,
  refine(
    obj({
      schemaVersion: literal(1),
      synthetic: literal(true),
      loanFileId: str({ min: 4, max: 43, pattern: LOAN_FILE_ID }),
      disposition: oneOf(["RELEASE", "RETURN", "HOLD"]),
      proposedAction: oneOf(["RELEASE_TO_CREDIT_COMMITTEE", "RETURN_TO_ANALYST"]),
      reasonCodes: arr(oneOf([...EXCEPTION_CODES, NO_EXCEPTIONS]), { min: 1, max: 10, unique: true }),
      counts: obj({ blocking: int({ min: 0, max: 40 }), review: int({ min: 0, max: 40 }), informational: int({ min: 0, max: 40 }) }),
      exceptions: arr(
        refine(
          obj({
            code: oneOf(EXCEPTION_CODES),
            severity: oneOf(["BLOCKING", "REVIEW", "INFORMATIONAL"]),
            checkId: nullable(str({ min: 1, max: 40 })),
            title: str({ min: 1, max: 120 }),
            reason: str({ min: 1, max: 600 }),
            citations: arr(citation, { max: 8 }),
          }),
          (e: TieException, path, issues) => {
            if (EXCEPTION_SEVERITY[e.code] !== e.severity) issues.push({ path: `${path}/severity`, code: "severity", message: "Severity does not match the code." });
          }
        ),
        { max: 30 }
      ),
      summary: str({ min: 1, max: 400 }),
      evidence: arr(EvidenceReferenceCheck, { max: 20 }),
    }),
    (d: DecisionV1, path, issues) => {
      const action = d.disposition === "RELEASE" ? "RELEASE_TO_CREDIT_COMMITTEE" : "RETURN_TO_ANALYST";
      if (d.proposedAction !== action) issues.push({ path: `${path}/proposedAction`, code: "action", message: "Action does not match the disposition." });
      for (const e of d.evidence) {
        if (e.end <= e.start) issues.push({ path: `${path}/evidence`, code: "range", message: "Evidence end must exceed start." });
      }
    }
  )
);

// ---------------------------------------------------------------------------
// Composite step inputs
// ---------------------------------------------------------------------------

/** An exact object whose values are validated by other contracts. */
export function composite<T>(id: string, parts: Record<string, Contract<unknown>>): Contract<T> {
  return defineContract<T>(id, 1, (value, path, issues) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      issues.push({ path, code: "type", message: "Expected an object." });
      return;
    }
    const v = value as Record<string, unknown>;
    for (const key of Object.keys(v)) {
      if (!(key in parts)) issues.push({ path: `${path}/${key}`, code: "unknown_key", message: "Unknown field." });
    }
    for (const [key, contract] of Object.entries(parts)) {
      const r = contract.validate(v[key]);
      if (!r.ok) for (const i of r.issues) issues.push({ ...i, path: `${path}/${key}${i.path}` });
    }
  });
}

export interface TieOutInputV1 {
  loanFile: LoanFileV1;
  intake: IntakeV1;
  extraction: ExtractionV1;
}

export interface ClassifyInputV1 extends TieOutInputV1 {
  tieout: TieOutV1;
}

export interface ProposalInputV1 {
  loanFile: LoanFileV1;
  tieout: TieOutV1;
  decision: DecisionV1;
}

const any = (c: Contract<unknown>) => c;
export const TieOutInputContract: Contract<TieOutInputV1> = composite<TieOutInputV1>("cre-tieout-input", {
  loanFile: any(LoanFileContract as Contract<unknown>),
  intake: any(IntakeContract as Contract<unknown>),
  extraction: any(ExtractionContract as Contract<unknown>),
});

export const ClassifyInputContract: Contract<ClassifyInputV1> = composite<ClassifyInputV1>("cre-classify-input", {
  loanFile: any(LoanFileContract as Contract<unknown>),
  intake: any(IntakeContract as Contract<unknown>),
  extraction: any(ExtractionContract as Contract<unknown>),
  tieout: any(TieOutContract as Contract<unknown>),
});

export const ProposalInputContract: Contract<ProposalInputV1> = composite<ProposalInputV1>("cre-proposal-input", {
  loanFile: any(LoanFileContract as Contract<unknown>),
  tieout: any(TieOutContract as Contract<unknown>),
  decision: any(DecisionContract as Contract<unknown>),
});

// ---------------------------------------------------------------------------
// Simulated servicing export (read-only tool) and the credit file record
// ---------------------------------------------------------------------------

export interface ServicingRecordV1 {
  schemaVersion: 1;
  synthetic: true;
  loanNumber: string;
  asOfDate: string;
  outstandingPrincipalCents: number;
  scheduledPaymentCents: number;
  paymentsMade: number;
}

export const ServicingRecordContract: Contract<ServicingRecordV1> = defineContract<ServicingRecordV1>(
  "cre-servicing-record",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    loanNumber: str({ min: 5, max: 20, pattern: /^SYN-[0-9]{4,8}$/ }),
    asOfDate: str({ min: 10, max: 10, pattern: ISO_DAY }),
    outstandingPrincipalCents: int({ min: 0, max: 100_000_000_000 }),
    scheduledPaymentCents: int({ min: 0, max: 10_000_000_000 }),
    paymentsMade: int({ min: 0, max: 600 }),
  })
);

export interface ServicingLookupInput {
  loanNumber: string;
  availableAfter: number | null;
}

export const ServicingLookupInputContract: Contract<ServicingLookupInput> = defineContract<ServicingLookupInput>(
  "cre-servicing-lookup-input",
  1,
  obj({ loanNumber: str({ min: 5, max: 20, pattern: /^SYN-[0-9]{4,8}$/ }), availableAfter: nullable(int({ min: 0 })) })
);

export interface ServicingLookupV1 {
  schemaVersion: 1;
  synthetic: true;
  loanNumber: string;
  found: boolean;
  asOfDate: string | null;
  outstandingPrincipalCents: number | null;
  scheduledPaymentCents: number | null;
  system: "simulated-servicing-export";
}

export const ServicingLookupContract: Contract<ServicingLookupV1> = defineContract<ServicingLookupV1>(
  "cre-servicing-lookup",
  1,
  obj({
    schemaVersion: literal(1),
    synthetic: literal(true),
    loanNumber: str({ min: 5, max: 20 }),
    found: bool(),
    asOfDate: nullable(str({ min: 10, max: 10, pattern: ISO_DAY })),
    outstandingPrincipalCents: nullableInt,
    scheduledPaymentCents: nullableInt,
    system: literal("simulated-servicing-export"),
  })
);
