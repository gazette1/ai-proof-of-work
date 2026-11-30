// The loan file text layer: number formatting, line locators, and the
// deterministic parser used by the intake step. The generator renders lines
// with the same formats; the parser never trusts the generator, it re-reads text.

import { inspectDocument } from "../../kernel/policy.ts";
import { DOC_IDS, DOC_PREFIX } from "./contracts.ts";
import type {
  AgreementTerms,
  DocId,
  InjectionHit,
  IntakeIssue,
  IntakeV1,
  LineRef,
  LoanFileV1,
  PackageSummary,
  ParsedValue,
  RentRollRow,
  RentRollSummary,
  T12Line,
} from "./contracts.ts";

export const SYNTHETIC_MARKER = "SYNTHETIC DEMONSTRATION LOAN FILE. Generated data; not a real borrower, property, or loan.";
export const SECTION_PREFIX = "### DOCUMENT ";

// ---------------------------------------------------------------------------
// Formatting (shared by generator, rules, and UI)
// ---------------------------------------------------------------------------

function group(whole: bigint): string {
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 12345678 cents -> "123,456.78". */
export function money(cents: number): string {
  const neg = cents < 0;
  const abs = BigInt(Math.abs(cents));
  const s = `${group(abs / 100n)}.${(abs % 100n).toString().padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}

/** Scaled integer with a fixed number of decimals: (1234, 2) -> "12.34". */
export function fixed(scaled: number, decimals: number): string {
  const neg = scaled < 0;
  const abs = Math.abs(scaled);
  const base = 10 ** decimals;
  const whole = Math.floor(abs / base);
  const frac = decimals === 0 ? "" : `.${String(abs % base).padStart(decimals, "0")}`;
  return `${neg ? "-" : ""}${whole}${frac}`;
}

/** Parse "1,234.56" to cents; null when the text is not a two-decimal amount. */
export function parseMoney(text: string): number | null {
  const m = /^(-?)(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})$/.exec(text);
  if (!m) return null;
  const v = Number((m[2] as string).replace(/,/g, "")) * 100 + Number(m[3]);
  if (!Number.isSafeInteger(v)) return null;
  return m[1] === "-" ? -v : v;
}

/** Parse a decimal with exactly `decimals` places into a scaled integer. */
export function parseScaled(text: string, decimals: number): number | null {
  const pattern = decimals === 0 ? /^(\d+)$/ : new RegExp(`^(\\d+)\\.(\\d{${decimals}})$`);
  const m = pattern.exec(text);
  if (!m) return null;
  const v = Number(m[1]) * 10 ** decimals + (decimals === 0 ? 0 : Number(m[2]));
  return Number.isSafeInteger(v) ? v : null;
}

/** All numbers in a quote, as plain decimals (commas removed). */
export function numbersIn(quote: string): number[] {
  return [...quote.matchAll(/-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, "")));
}

// ---------------------------------------------------------------------------
// Lines and sections
// ---------------------------------------------------------------------------

export interface TextLine {
  start: number;
  end: number;
  text: string;
}

export function splitLines(text: string): TextLine[] {
  const out: TextLine[] = [];
  let start = 0;
  for (const raw of text.split("\n")) {
    out.push({ start, end: start + raw.length, text: raw });
    start += raw.length + 1;
  }
  return out;
}

const LOCATED = /^\[((?:LA|PS|T12|RR)-[A-Z0-9.]{1,8})\] (.+)$/;

export interface Section {
  documentId: DocId;
  title: string;
  start: number;
  end: number;
  lines: (LineRef & { body: string })[];
  unlocated: TextLine[];
}

/** Split the text layer into document sections. Unknown section names are reported. */
export function sections(text: string): { sections: Section[]; unexpected: string[] } {
  const out: Section[] = [];
  const unexpected: string[] = [];
  let current: Section | null = null;
  for (const line of splitLines(text)) {
    if (line.text.startsWith(SECTION_PREFIX)) {
      const m = /^### DOCUMENT ([a-z0-9-]+): (.+)$/.exec(line.text);
      const id = m?.[1] as DocId | undefined;
      if (!m || !id || !(DOC_IDS as readonly string[]).includes(id)) {
        unexpected.push(line.text.slice(0, 60));
        current = null;
        continue;
      }
      current = { documentId: id, title: m[2] as string, start: line.start, end: line.end, lines: [], unlocated: [] };
      out.push(current);
      continue;
    }
    if (!current) continue;
    current.end = line.end;
    if (line.text.trim() === "") continue;
    const m = LOCATED.exec(line.text);
    if (m && (m[1] as string).startsWith(`${DOC_PREFIX[current.documentId]}-`)) {
      current.lines.push({ documentId: current.documentId, locator: m[1] as string, start: line.start, end: line.end, body: m[2] as string });
    } else {
      current.unlocated.push(line);
    }
  }
  return { sections: out, unexpected };
}

/** The exact text of one document section, as sent to the extraction step. */
export function sectionText(text: string, section: Section): string {
  return text.slice(section.start, section.end);
}

// ---------------------------------------------------------------------------
// Intake parser
// ---------------------------------------------------------------------------

function ref(line: LineRef): LineRef {
  return { documentId: line.documentId, locator: line.locator, start: line.start, end: line.end };
}

function pv(line: LineRef, value: number | null): ParsedValue | null {
  return value === null ? null : { ...ref(line), value };
}

const T12_ROW = /^(\d{4}-\d{2}|Total) \| GPR (-?[\d,]+\.\d{2}) \| Vacancy (-?[\d,]+\.\d{2}) \| Other (-?[\d,]+\.\d{2}) \| EGI (-?[\d,]+\.\d{2}) \| Opex (-?[\d,]+\.\d{2}) \| NOI (-?[\d,]+\.\d{2})$/;
const RR_ROW = /^([A-Za-z0-9]{1,8}) \| (Studio|1BR|2BR|3BR) \| (Occupied|Vacant) \| (\d{4}-\d{2}-\d{2}|none) \| ([\d,]+\.\d{2}) \| ([\d,]+\.\d{2})$/;
const RR_SUM = /^Summary: total units (\d+) \| occupied units (\d+) \| total in-place monthly rent ([\d,]+\.\d{2})$/;

/** Locators whose line must parse to a value; others are narrative text. */
const VALUE_LINES: Record<string, RegExp> = {
  "LA-1.02": /^Original principal amount: ([\d,]+\.\d{2})$/,
  "LA-1.03": /^Interest rate: (\d+\.\d{3})% per annum, fixed$/,
  "LA-1.04": /^Amortization: (\d+) months; level monthly payments of principal and interest$/,
  "LA-6.02": /^"Replacement Reserves" means ([\d,]+\.\d{2}) per unit per year/,
  "LA-7.01": /Debt Service Coverage Ratio of not less than (\d+\.\d{2}) to 1\.00/,
  "LA-7.02": /Debt Yield of not less than (\d+\.\d{2})%/,
  "LA-7.03": /Occupancy of not less than (\d+\.\d)%/,
  "PS-02": /^Stated occupancy: (\d+\.\d)%$/,
  "PS-03": /^Stated in-place monthly rent: ([\d,]+\.\d{2})$/,
  "PS-04": /^Stated trailing-12 EGI: ([\d,]+\.\d{2})$/,
  "PS-05": /^Stated NOI \(agreement basis\): (-?[\d,]+\.\d{2})$/,
  "PS-06": /^Stated annual debt service: ([\d,]+\.\d{2})$/,
  "PS-07": /^Stated DSCR: (\d+\.\d{2})x$/,
  "PS-08": /^Stated debt yield: (\d+\.\d{2})%$/,
};

function valueFor(locator: string, body: string): number | null {
  const pattern = VALUE_LINES[locator];
  if (!pattern) return null;
  const m = pattern.exec(body);
  const raw = m?.[1];
  if (raw === undefined) return null;
  switch (locator) {
    case "LA-1.03":
      return parseScaled(raw, 3);
    case "LA-1.04":
      return parseScaled(raw, 0);
    case "LA-7.01":
    case "LA-7.02":
    case "PS-07":
    case "PS-08":
      return parseScaled(raw, 2);
    case "LA-7.03":
    case "PS-02":
      return parseScaled(raw, 1);
    default:
      return parseMoney(raw);
  }
}

function t12Line(line: LineRef & { body: string }): T12Line | null {
  const m = T12_ROW.exec(line.body);
  if (!m) return null;
  const nums = [m[2], m[3], m[4], m[5], m[6], m[7]].map((x) => parseMoney(x as string));
  if (nums.some((n) => n === null)) return null;
  const [gpr, vac, other, egi, opex, noi] = nums as number[];
  return {
    ...ref(line),
    period: m[1] === "Total" ? "TOTAL" : (m[1] as string),
    gprCents: gpr as number,
    vacancyCents: vac as number,
    otherIncomeCents: other as number,
    egiCents: egi as number,
    opexCents: opex as number,
    noiCents: noi as number,
  };
}

/** Parse and validate a loan file's text layer. Pure; the same text gives the same result. */
export function parseLoanFile(file: LoanFileV1, receivedAt: number): IntakeV1 {
  const issues: IntakeIssue[] = [];
  const { sections: found, unexpected } = sections(file.text);
  for (const u of unexpected) issues.push({ documentId: null, locator: null, code: "SECTION_UNEXPECTED", message: `Unexpected section header: ${u}` });
  const byId = new Map<DocId, Section>();
  for (const s of found) {
    if (byId.has(s.documentId)) issues.push({ documentId: s.documentId, locator: null, code: "SECTION_UNEXPECTED", message: "The document appears twice." });
    else byId.set(s.documentId, s);
  }
  const missing: DocId[] = [];
  const documents = file.manifest.map((m) => {
    const s = byId.get(m.documentId);
    if (m.received && !s) issues.push({ documentId: m.documentId, locator: null, code: "SECTION_MISSING", message: "The manifest lists this document as received but the text has no section for it." });
    if (!m.received && s) issues.push({ documentId: m.documentId, locator: null, code: "SECTION_UNEXPECTED", message: "The manifest lists this document as not received but the text contains it." });
    if (!m.received || !s) missing.push(m.documentId);
    return { documentId: m.documentId, received: m.received && s !== undefined, lineCount: s ? s.lines.length : 0 };
  });

  const lines: LineRef[] = [];
  const seen = new Set<string>();
  for (const s of found) {
    for (const u of s.unlocated.slice(0, 5)) {
      issues.push({ documentId: s.documentId, locator: null, code: "LINE_UNPARSED", message: `A line has no locator: ${u.text.slice(0, 60)}` });
    }
    for (const l of s.lines) {
      if (seen.has(l.locator)) issues.push({ documentId: s.documentId, locator: l.locator, code: "DUPLICATE_LOCATOR", message: "The locator appears more than once." });
      seen.add(l.locator);
      lines.push(ref(l));
    }
  }

  const line = (id: DocId, locator: string) => byId.get(id)?.lines.find((l) => l.locator === locator) ?? null;
  const value = (id: DocId, locator: string): ParsedValue | null => {
    const l = line(id, locator);
    if (!l) return null;
    const v = valueFor(locator, l.body);
    if (v === null) issues.push({ documentId: id, locator, code: "VALUE_UNPARSED", message: "The line does not have the expected format." });
    return pv(l, v);
  };
  const lineOnly = (id: DocId, locator: string): LineRef | null => {
    const l = line(id, locator);
    return l ? ref(l) : null;
  };

  let agreement: AgreementTerms | null = null;
  if (byId.has("loan-agreement")) {
    agreement = {
      originalPrincipalCents: value("loan-agreement", "LA-1.02"),
      interestRateMilliPct: value("loan-agreement", "LA-1.03"),
      amortizationMonths: value("loan-agreement", "LA-1.04"),
      reservePerUnitCents: value("loan-agreement", "LA-6.02"),
      dscrMinimumHundredths: value("loan-agreement", "LA-7.01"),
      debtYieldMinimumHundredthsPct: value("loan-agreement", "LA-7.02"),
      occupancyMinimumTenthsPct: value("loan-agreement", "LA-7.03"),
      noiDefinition: lineOnly("loan-agreement", "LA-6.03"),
      dscrDefinition: lineOnly("loan-agreement", "LA-6.05"),
      debtYieldDefinition: lineOnly("loan-agreement", "LA-6.06"),
      occupancyDefinition: lineOnly("loan-agreement", "LA-6.07"),
      testPeriodDefinition: lineOnly("loan-agreement", "LA-6.08"),
    };
  }

  let packageSummary: PackageSummary | null = null;
  if (byId.has("package-summary")) {
    packageSummary = {
      occupancyTenthsPct: value("package-summary", "PS-02"),
      inPlaceRentCents: value("package-summary", "PS-03"),
      egiCents: value("package-summary", "PS-04"),
      noiCents: value("package-summary", "PS-05"),
      annualDebtServiceCents: value("package-summary", "PS-06"),
      dscrHundredths: value("package-summary", "PS-07"),
      debtYieldHundredthsPct: value("package-summary", "PS-08"),
    };
  }

  let t12: IntakeV1["t12"] = null;
  const t12s = byId.get("t12");
  if (t12s) {
    const months: T12Line[] = [];
    let total: T12Line | null = null;
    for (const l of t12s.lines) {
      if (l.locator === "T12-COL" || l.locator === "T12-NOTE") continue;
      const parsed = t12Line(l);
      if (!parsed) {
        issues.push({ documentId: "t12", locator: l.locator, code: "VALUE_UNPARSED", message: "The operating statement line does not have the expected format." });
        continue;
      }
      if (l.locator === "T12-TOT") total = parsed;
      else months.push(parsed);
    }
    t12 = { months: months.slice(0, 24), total };
  }

  let rentRoll: IntakeV1["rentRoll"] = null;
  const rrs = byId.get("rent-roll");
  if (rrs) {
    const asOf = /as of (\d{4}-\d{2}-\d{2})$/.exec(rrs.title)?.[1] ?? null;
    let summary: RentRollSummary | null = null;
    const rows: RentRollRow[] = [];
    for (const l of rrs.lines) {
      if (l.locator === "RR-COL" || l.locator === "RR-NOTE") continue;
      if (l.locator === "RR-SUM") {
        const m = RR_SUM.exec(l.body);
        const rent = m ? parseMoney(m[3] as string) : null;
        if (!m || rent === null) {
          issues.push({ documentId: "rent-roll", locator: l.locator, code: "VALUE_UNPARSED", message: "The rent roll summary line does not have the expected format." });
          continue;
        }
        summary = { ...ref(l), totalUnits: Number(m[1]), occupiedUnits: Number(m[2]), inPlaceRentCents: rent };
        continue;
      }
      const m = RR_ROW.exec(l.body);
      const market = m ? parseMoney(m[5] as string) : null;
      const inPlace = m ? parseMoney(m[6] as string) : null;
      if (!m || market === null || inPlace === null) {
        issues.push({ documentId: "rent-roll", locator: l.locator, code: "VALUE_UNPARSED", message: "The rent roll row does not have the expected format." });
        continue;
      }
      rows.push({
        ...ref(l),
        unit: m[1] as string,
        unitType: m[2] as string,
        status: m[3] as "Occupied" | "Vacant",
        leaseEnd: m[4] === "none" ? null : (m[4] as string),
        marketRentCents: market,
        inPlaceRentCents: inPlace,
      });
    }
    rentRoll = { asOfDate: asOf, summary, rows: rows.slice(0, 160) };
  }

  // Instruction-like text anywhere in the file is flagged and mapped to its line.
  const findings: InjectionHit[] = [];
  for (const f of inspectDocument(file.text)) {
    const host = lines.find((l) => f.start >= l.start && f.start < l.end);
    if (!host) continue;
    findings.push({ ...ref(host), rule: f.rule, excerpt: f.excerpt.slice(0, 80) });
  }

  return {
    schemaVersion: 1,
    synthetic: true,
    loanFileId: file.loanFileId,
    receivedAt,
    documents,
    missingDocuments: missing,
    issues: issues.slice(0, 50),
    lines,
    agreement,
    packageSummary,
    t12,
    rentRoll,
    injection: { flagged: findings.length > 0, findings: findings.slice(0, 50) },
  };
}

/** The text of a cited line, or null when the locator is unknown. */
export function lineText(text: string, lines: readonly LineRef[], locator: string): (LineRef & { quote: string }) | null {
  const l = lines.find((x) => x.locator === locator);
  return l ? { ...ref(l), quote: text.slice(l.start, l.end) } : null;
}
