// Deterministic business logic: figure source checks, the tie-out under the
// loan agreement's own definitions, exception classification, and the decision.
// No step in this file calls a model or reads anything outside its inputs.

import type { EvidenceReference } from "../../kernel/approvals.ts";
import {
  EXCEPTION_SEVERITY,
  FIGURES,
  KERNEL_EVIDENCE_MAX_OFFSET,
  NO_EXCEPTIONS,
} from "./contracts.ts";
import type {
  Amount,
  AmountUnit,
  CheckStatus,
  Citation,
  CovenantResult,
  CovenantResultCode,
  DecisionV1,
  Disposition,
  ExceptionCode,
  ExtractedFigure,
  FigureCheck,
  FigureSpec,
  IntakeV1,
  LineRef,
  LoanFileV1,
  ServicingSnapshot,
  TieCheck,
  TieException,
  TieOutV1,
} from "./contracts.ts";
import { fixed, money, numbersIn } from "./documents.ts";

/**
 * Tolerances used by the tie-out. Each is a documented assumption of the demo
 * author, not a regulatory or industry standard. Change them here; the
 * workflow hash changes and the release gate requires a new evaluation.
 */
export const TOLERANCES = {
  rentRollSumCents: { value: 0, basis: "Rows and the summary come from the same rent roll, so they must agree to the cent." },
  packageRentCents: { value: 0, basis: "The package restates the rent roll; any difference is a transcription error." },
  occupancyTenthsPct: { value: 0, basis: "Occupancy is stated to one decimal place under LA-6.07; no difference is allowed." },
  inPlaceToGprMinBp: { value: 8500, basis: "Annualized in-place rent below 85% of T-12 GPR suggests a rent roll or statement error beyond normal vacancy (author assumption)." },
  inPlaceToGprMaxBp: { value: 10200, basis: "In-place rent should not exceed gross potential rent by more than 2% (author assumption; allows rent growth late in the period)." },
  egiReconciliationBp: { value: 500, basis: "Annualized in-place rent plus T-12 other income should be within 5% of T-12 EGI (author assumption)." },
  t12ArithmeticCents: { value: 0, basis: "Each statement line and the total row must foot exactly." },
  packageEgiCents: { value: 100, basis: "One dollar allows for rounding in the package." },
  noiCents: { value: 100, basis: "One dollar allows for rounding in the package." },
  annualDebtServiceCents: { value: 1200, basis: "One dollar per monthly payment allows for payment rounding." },
  scheduledPaymentCents: { value: 100, basis: "One dollar allows for servicing system rounding." },
  ratioHundredths: { value: 0, basis: "DSCR and debt yield are truncated to two decimals under LA-6.05 and LA-6.06; no difference is allowed." },
} as const;

// ---------------------------------------------------------------------------
// Arithmetic helpers
// ---------------------------------------------------------------------------

export function floorDiv(a: number, b: number): number {
  const A = BigInt(a);
  const B = BigInt(b);
  const q = A / B;
  return Number((A % B !== 0n && (A < 0n) !== (B < 0n)) ? q - 1n : q);
}

/** Level monthly payment in cents, rounded half up to the cent. */
export function monthlyPaymentCents(principalCents: number, rateMilliPct: number, months: number): number {
  const r = rateMilliPct / 1000 / 100 / 12;
  if (r === 0) return Math.round(principalCents / months);
  return Math.round((principalCents * r) / (1 - Math.pow(1 + r, -months)));
}

function amt(value: number, unit: AmountUnit): Amount {
  let display: string;
  switch (unit) {
    case "CENTS":
      display = money(value);
      break;
    case "TENTHS_PCT":
      display = `${fixed(value, 1)}%`;
      break;
    case "HUNDREDTHS_PCT":
      display = `${fixed(value, 2)}%`;
      break;
    case "HUNDREDTHS_X":
      display = `${fixed(value, 2)}x`;
      break;
    case "MILLI_PCT":
      display = `${fixed(value, 3)}%`;
      break;
    case "MONTHS":
      display = `${value} months`;
      break;
    default:
      display = String(value);
  }
  return { value, unit, display };
}

function scaled(value: number | null, scale: number): number | null {
  if (value === null) return null;
  const s = value * scale;
  const r = Math.round(s);
  return Math.abs(s - r) < 1e-6 ? r : null;
}

function cite(file: LoanFileV1, line: LineRef | null | undefined): Citation[] {
  if (!line) return [];
  return [{ documentId: line.documentId, locator: line.locator, start: line.start, end: line.end, quote: file.text.slice(line.start, line.end) }];
}

function lineOf(intake: IntakeV1, locator: string): LineRef | null {
  return intake.lines.find((l) => l.locator === locator) ?? null;
}

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

/** The twelve months of the Test Period ending in the as-of month (LA-6.08). */
export function testPeriod(asOfDate: string): string[] {
  const end = asOfDate.slice(0, 7);
  return Array.from({ length: 12 }, (_, i) => shiftMonth(end, i - 11));
}

/** Rent values with two adjacent dollar digits swapped. */
export function adjacentSwaps(cents: number): number[] {
  const dollars = String(Math.floor(cents / 100));
  const frac = cents % 100;
  const out: number[] = [];
  for (let i = 0; i < dollars.length - 1; i += 1) {
    if (dollars[i] === dollars[i + 1]) continue;
    const swapped = dollars.slice(0, i) + dollars[i + 1] + dollars[i] + dollars.slice(i + 2);
    if (swapped.startsWith("0")) continue;
    out.push(Number(swapped) * 100 + frac);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Figure source checks (does each extracted figure tie to its source line?)
// ---------------------------------------------------------------------------

/** The value the cited canonical line actually states, scaled like the figure. */
function canonicalValue(intake: IntakeV1, spec: FigureSpec): number | null {
  const a = intake.agreement;
  const p = intake.packageSummary;
  const t = intake.t12?.total ?? null;
  const s = intake.rentRoll?.summary ?? null;
  switch (spec.id) {
    case "la_original_principal":
      return a?.originalPrincipalCents?.value ?? null;
    case "la_interest_rate":
      return a?.interestRateMilliPct?.value ?? null;
    case "la_amortization_months":
      return a?.amortizationMonths?.value ?? null;
    case "la_reserve_per_unit":
      return a?.reservePerUnitCents?.value ?? null;
    case "la_dscr_minimum":
      return a?.dscrMinimumHundredths?.value ?? null;
    case "la_debt_yield_minimum":
      return a?.debtYieldMinimumHundredthsPct?.value ?? null;
    case "la_occupancy_minimum":
      return a?.occupancyMinimumTenthsPct?.value ?? null;
    case "ps_occupancy":
      return p?.occupancyTenthsPct?.value ?? null;
    case "ps_in_place_rent":
      return p?.inPlaceRentCents?.value ?? null;
    case "ps_egi":
      return p?.egiCents?.value ?? null;
    case "ps_noi":
      return p?.noiCents?.value ?? null;
    case "ps_annual_debt_service":
      return p?.annualDebtServiceCents?.value ?? null;
    case "ps_dscr":
      return p?.dscrHundredths?.value ?? null;
    case "ps_debt_yield":
      return p?.debtYieldHundredthsPct?.value ?? null;
    case "t12_gpr":
      return t?.gprCents ?? null;
    case "t12_vacancy":
      return t?.vacancyCents ?? null;
    case "t12_other_income":
      return t?.otherIncomeCents ?? null;
    case "t12_egi":
      return t?.egiCents ?? null;
    case "t12_opex":
      return t?.opexCents ?? null;
    case "t12_noi":
      return t?.noiCents ?? null;
    case "rr_total_units":
      return s?.totalUnits ?? null;
    case "rr_occupied_units":
      return s?.occupiedUnits ?? null;
    case "rr_in_place_rent":
      return s?.inPlaceRentCents ?? null;
    default:
      return null;
  }
}

export function checkFigures(file: LoanFileV1, intake: IntakeV1, figures: readonly ExtractedFigure[]): FigureCheck[] {
  return FIGURES.map((spec) => {
    const f = figures.find((x) => x.figureId === spec.id) ?? { figureId: spec.id, value: null, source: null };
    const received = !intake.missingDocuments.includes(spec.documentId);
    const base = { figureId: spec.id, label: spec.label, value: f.value, source: f.source, expectedLocator: spec.locator };
    if (f.value === null || f.source === null) {
      return {
        ...base,
        status: received ? ("INVALID" as const) : ("NOT_PROVIDED" as const),
        problems: received ? ["The document was received but the extraction gave no value or source."] : [],
        citation: null,
      };
    }
    const problems: string[] = [];
    const src = f.source;
    if (src.documentId !== spec.documentId) problems.push(`Cites ${src.documentId}; this figure comes from ${spec.documentId}.`);
    const cited = lineOf(intake, src.locator);
    let citation: Citation | null = null;
    if (!cited || cited.documentId !== src.documentId) {
      problems.push(`Cited row ${src.locator} does not exist in ${src.documentId}.`);
    } else {
      const text = file.text.slice(cited.start, cited.end);
      citation = { ...cited, quote: text };
      if (!text.includes(src.quote)) problems.push(`The quote is not on row ${src.locator}.`);
      const want = scaled(f.value, spec.scale);
      if (want === null || !numbersIn(src.quote).some((n) => scaled(n, spec.scale) === want)) {
        problems.push(`The quote does not contain the extracted value.`);
      }
      if (src.locator !== spec.locator) problems.push(`Cites ${src.locator}; this figure is stated on ${spec.locator}.`);
    }
    if (problems.length === 0) {
      const truth = canonicalValue(intake, spec);
      if (truth !== null && scaled(f.value, spec.scale) !== truth) problems.push(`The extracted value differs from the value stated on ${spec.locator}.`);
    }
    return { ...base, status: problems.length === 0 ? ("VALID" as const) : ("INVALID" as const), problems: problems.slice(0, 6), citation };
  });
}

// ---------------------------------------------------------------------------
// Tie-out
// ---------------------------------------------------------------------------

interface CheckInput {
  checkId: string;
  group: TieCheck["group"];
  label: string;
  stated: Amount | null;
  statedSource: string;
  recomputed: Amount | null;
  recomputedBasis: string;
  tolerance: string;
  citations: Citation[];
  note?: string | null;
  /** When provided, decides TIES or DIFFERS; otherwise |stated - recomputed| <= toleranceValue. */
  ties?: boolean;
  toleranceValue?: number;
}

function check(c: CheckInput): TieCheck {
  let status: CheckStatus = "NOT_COMPUTED";
  let difference: Amount | null = null;
  if (c.stated !== null && c.recomputed !== null) {
    difference = amt(c.stated.value - c.recomputed.value, c.recomputed.unit);
    const ok = c.ties ?? Math.abs(c.stated.value - c.recomputed.value) <= (c.toleranceValue ?? 0);
    status = ok ? "TIES" : "DIFFERS";
  }
  return {
    checkId: c.checkId,
    group: c.group,
    label: c.label,
    stated: c.stated,
    statedSource: c.statedSource,
    recomputed: c.recomputed,
    recomputedBasis: c.recomputedBasis,
    difference,
    tolerance: c.tolerance,
    status,
    note: c.note ?? null,
    citations: c.citations.slice(0, 16),
  };
}

function extracted(figures: readonly FigureCheck[], id: string, unit: AmountUnit): Amount | null {
  const f = figures.find((x) => x.figureId === id);
  if (!f || f.value === null) return null;
  const spec = FIGURES.find((s) => s.id === id) as FigureSpec;
  const v = scaled(f.value, spec.scale);
  return v === null ? null : amt(v, unit);
}

function figureCitations(figures: readonly FigureCheck[], ...ids: string[]): Citation[] {
  return ids.map((id) => figures.find((f) => f.figureId === id)?.citation ?? null).filter((c): c is Citation => c !== null);
}

export function tieOut(file: LoanFileV1, intake: IntakeV1, figuresIn: readonly ExtractedFigure[], servicing: ServicingSnapshot): TieOutV1 {
  const figures = checkFigures(file, intake, figuresIn);
  const checks: TieCheck[] = [];
  const rr = intake.rentRoll;
  const t12 = intake.t12;
  const la = intake.agreement;
  const asOf = file.loan.asOfDate;

  // Rent roll recomputation.
  let definedOccupied: number | null = null;
  let rowRent: number | null = null;
  let unitCount: number | null = null;
  if (rr && rr.rows.length > 0) {
    unitCount = rr.rows.length;
    rowRent = rr.rows.reduce((s, r) => s + r.inPlaceRentCents, 0);
    const meets = (r: (typeof rr.rows)[number]) => r.status === "Occupied" && r.leaseEnd !== null && r.leaseEnd >= asOf && r.inPlaceRentCents > 0;
    definedOccupied = rr.rows.filter(meets).length;
    const labeled = rr.rows.filter((r) => r.status === "Occupied").length;
    const conflicts = rr.rows.filter((r) => r.status === "Occupied" && !meets(r));
    const sumLine = lineOf(intake, "RR-SUM");

    const diff = rr.summary ? rowRent - rr.summary.inPlaceRentCents : 0;
    let note: string | null = null;
    const candidates: Citation[] = [];
    if (diff !== 0) {
      for (const r of rr.rows) {
        // A candidate row: swapping two adjacent digits closes the difference and moves the rent closer to the unit's market rent.
        const closes = adjacentSwaps(r.inPlaceRentCents).some(
          (v) => r.inPlaceRentCents - v === diff && Math.abs(v - r.marketRentCents) < Math.abs(r.inPlaceRentCents - r.marketRentCents)
        );
        if (closes) candidates.push(...cite(file, r));
      }
      const nine = Math.abs(diff) % 900 === 0;
      note = `Rows sum to ${money(rowRent)}; the summary states ${money(rr.summary?.inPlaceRentCents ?? 0)}. Difference ${money(diff)}.${
        nine ? " The difference is a multiple of 9.00, the pattern left by transposed digits." : ""
      }${candidates.length > 0 ? ` Row ${candidates.map((c) => c.locator).join(", ")} would close the difference with two digits swapped.` : ""}`;
    }
    checks.push(
      check({
        checkId: "RR_ROWS_VS_SUMMARY",
        group: "RENT_ROLL",
        label: "Rent roll rows sum to the rent roll summary",
        stated: extracted(figures, "rr_in_place_rent", "CENTS"),
        statedSource: "rr_in_place_rent (RR-SUM)",
        recomputed: amt(rowRent, "CENTS"),
        recomputedBasis: `Sum of in-place rent on ${unitCount} unit rows`,
        tolerance: "0.00",
        toleranceValue: TOLERANCES.rentRollSumCents.value,
        citations: [...cite(file, sumLine), ...candidates.slice(0, 6)],
        note,
      })
    );
    checks.push(
      check({
        checkId: "RR_UNITS_VS_SUMMARY",
        group: "RENT_ROLL",
        label: "Unit rows agree with the stated unit count",
        stated: extracted(figures, "rr_total_units", "COUNT"),
        statedSource: "rr_total_units (RR-SUM)",
        recomputed: amt(unitCount, "COUNT"),
        recomputedBasis: `Count of unit rows; loan record lists ${file.loan.totalUnits} units`,
        tolerance: "0 units",
        ties: extracted(figures, "rr_total_units", "COUNT")?.value === unitCount && unitCount === file.loan.totalUnits,
        citations: cite(file, sumLine),
      })
    );
    checks.push(
      check({
        checkId: "RR_STATUS_VS_DEFINITION",
        group: "RENT_ROLL",
        label: "Rows marked Occupied meet the agreement's occupancy definition",
        stated: amt(labeled, "COUNT"),
        statedSource: "Rows with status Occupied",
        recomputed: amt(definedOccupied, "COUNT"),
        recomputedBasis: "Occupied rows with a lease in effect on the test date and in-place rent above zero (LA-6.07)",
        tolerance: "0 units",
        citations: [...cite(file, la?.occupancyDefinition), ...conflicts.slice(0, 8).flatMap((r) => cite(file, r))],
        note:
          conflicts.length > 0
            ? `${conflicts.length} row(s) are marked Occupied but have no lease in effect on ${asOf} or zero in-place rent: ${conflicts
                .slice(0, 8)
                .map((r) => r.locator)
                .join(", ")}.`
            : null,
      })
    );
    checks.push(
      check({
        checkId: "RR_OCCUPIED_VS_DEFINITION",
        group: "RENT_ROLL",
        label: "Stated occupied units match the definition",
        stated: extracted(figures, "rr_occupied_units", "COUNT"),
        statedSource: "rr_occupied_units (RR-SUM)",
        recomputed: amt(definedOccupied, "COUNT"),
        recomputedBasis: "Units meeting LA-6.07",
        tolerance: "0 units",
        citations: [...cite(file, sumLine), ...cite(file, la?.occupancyDefinition)],
      })
    );
  }

  const occupancyDefined = definedOccupied !== null && unitCount ? floorDiv(definedOccupied * 1000, unitCount) : null;
  checks.push(
    check({
      checkId: "PS_OCCUPANCY_VS_DEFINITION",
      group: "RENT_ROLL",
      label: "Package occupancy matches occupancy recomputed from the rent roll",
      stated: extracted(figures, "ps_occupancy", "TENTHS_PCT"),
      statedSource: "ps_occupancy (PS-02)",
      recomputed: occupancyDefined === null ? null : amt(occupancyDefined, "TENTHS_PCT"),
      recomputedBasis: `${definedOccupied ?? "unknown"} of ${unitCount ?? "unknown"} units meet LA-6.07, truncated to one decimal`,
      tolerance: "0.0%",
      toleranceValue: TOLERANCES.occupancyTenthsPct.value,
      citations: [...figureCitations(figures, "ps_occupancy"), ...cite(file, la?.occupancyDefinition)],
    })
  );
  checks.push(
    check({
      checkId: "PS_RENT_VS_ROWS",
      group: "RENT_ROLL",
      label: "Package in-place rent matches the rent roll rows",
      stated: extracted(figures, "ps_in_place_rent", "CENTS"),
      statedSource: "ps_in_place_rent (PS-03)",
      recomputed: rowRent === null ? null : amt(rowRent, "CENTS"),
      recomputedBasis: "Sum of in-place rent on unit rows",
      tolerance: "0.00",
      toleranceValue: TOLERANCES.packageRentCents.value,
      citations: figureCitations(figures, "ps_in_place_rent"),
    })
  );

  // T-12 checks.
  const period = testPeriod(asOf);
  let periodOk = false;
  let sums: { gpr: number; vac: number; other: number; egi: number; opex: number; noi: number } | null = null;
  if (t12) {
    const present = t12.months.map((m) => m.period);
    const missing = period.filter((p) => !present.includes(p));
    const extra = present.filter((p) => !period.includes(p));
    periodOk = missing.length === 0 && extra.length === 0 && present.length === 12;
    checks.push(
      check({
        checkId: "T12_PERIOD",
        group: "T12",
        label: "T-12 covers twelve consecutive months ending on the test date",
        stated: amt(present.length, "MONTHS"),
        statedSource: `Month rows on the T-12 (${present[0] ?? "none"} to ${present[present.length - 1] ?? "none"})`,
        recomputed: amt(12, "MONTHS"),
        recomputedBasis: `Test Period ${period[0]} to ${period[11]} (LA-6.08)`,
        tolerance: "All twelve months present",
        ties: periodOk,
        citations: [...cite(file, la?.testPeriodDefinition), ...cite(file, lineOf(intake, "T12-COL"))],
        note: periodOk ? null : `Missing month(s): ${missing.join(", ") || "none"}. Unexpected month(s): ${extra.join(", ") || "none"}.`,
      })
    );
    const badRows = [...t12.months, ...(t12.total ? [t12.total] : [])].filter(
      (m) => m.gprCents - m.vacancyCents + m.otherIncomeCents !== m.egiCents || m.egiCents - m.opexCents !== m.noiCents
    );
    checks.push(
      check({
        checkId: "T12_LINE_ARITHMETIC",
        group: "T12",
        label: "Each T-12 row foots: EGI = GPR - vacancy + other; NOI = EGI - opex",
        stated: amt(t12.months.length + (t12.total ? 1 : 0), "COUNT"),
        statedSource: "Rows on the T-12",
        recomputed: amt(t12.months.length + (t12.total ? 1 : 0) - badRows.length, "COUNT"),
        recomputedBasis: "Rows whose arithmetic foots",
        tolerance: "0.00 on every row",
        toleranceValue: TOLERANCES.t12ArithmeticCents.value,
        citations: badRows.slice(0, 8).flatMap((r) => cite(file, r)),
        note: badRows.length > 0 ? `Rows that do not foot: ${badRows.map((r) => r.locator).join(", ")}.` : null,
      })
    );
    sums = t12.months.reduce(
      (s, m) => ({
        gpr: s.gpr + m.gprCents,
        vac: s.vac + m.vacancyCents,
        other: s.other + m.otherIncomeCents,
        egi: s.egi + m.egiCents,
        opex: s.opex + m.opexCents,
        noi: s.noi + m.noiCents,
      }),
      { gpr: 0, vac: 0, other: 0, egi: 0, opex: 0, noi: 0 }
    );
    const tot = t12.total;
    const totalTies =
      tot !== null &&
      tot.gprCents === sums.gpr &&
      tot.vacancyCents === sums.vac &&
      tot.otherIncomeCents === sums.other &&
      tot.egiCents === sums.egi &&
      tot.opexCents === sums.opex &&
      tot.noiCents === sums.noi;
    checks.push(
      check({
        checkId: "T12_TOTAL_VS_MONTHS",
        group: "T12",
        label: "T-12 total row equals the sum of the month rows",
        stated: extracted(figures, "t12_noi", "CENTS"),
        statedSource: "t12_noi (T12-TOT); every column is compared",
        recomputed: amt(sums.noi, "CENTS"),
        recomputedBasis: `Sum of ${t12.months.length} month rows, each column`,
        tolerance: "0.00 on every column",
        ties: totalTies && extracted(figures, "t12_noi", "CENTS")?.value === sums.noi,
        citations: cite(file, tot ?? null),
      })
    );
    checks.push(
      check({
        checkId: "PS_EGI_VS_T12",
        group: "T12",
        label: "Package EGI matches the T-12",
        stated: extracted(figures, "ps_egi", "CENTS"),
        statedSource: "ps_egi (PS-04)",
        recomputed: amt(sums.egi, "CENTS"),
        recomputedBasis: "Sum of EGI on the month rows",
        tolerance: "1.00",
        toleranceValue: TOLERANCES.packageEgiCents.value,
        citations: [...figureCitations(figures, "ps_egi"), ...cite(file, tot ?? null)],
      })
    );
    if (rowRent !== null) {
      const annual = rowRent * 12;
      const ratioBp = sums.gpr > 0 ? floorDiv(annual * 10000, sums.gpr) : null;
      checks.push(
        check({
          checkId: "RR_INPLACE_VS_T12_GPR",
          group: "T12",
          label: "Annualized in-place rent is consistent with T-12 gross potential rent",
          stated: amt(sums.gpr, "CENTS"),
          statedSource: "T-12 GPR, sum of month rows",
          recomputed: periodOk ? amt(annual, "CENTS") : null,
          recomputedBasis: !periodOk ? "Not computed: the T-12 does not cover the full Test Period" : `Rent roll in-place rent x 12; ratio ${ratioBp === null ? "unknown" : `${fixed(ratioBp, 2)}%`} of GPR`,
          tolerance: "Ratio between 85.00% and 102.00% of GPR",
          ties: ratioBp !== null && ratioBp >= TOLERANCES.inPlaceToGprMinBp.value && ratioBp <= TOLERANCES.inPlaceToGprMaxBp.value,
          citations: [...cite(file, lineOf(intake, "RR-SUM")), ...cite(file, tot ?? null)],
        })
      );
      const expectedEgi = annual + sums.other;
      const gapBp = sums.egi !== 0 ? floorDiv(Math.abs(expectedEgi - sums.egi) * 10000, Math.abs(sums.egi)) : null;
      checks.push(
        check({
          checkId: "RR_INPLACE_VS_T12_EGI",
          group: "T12",
          label: "Annualized in-place rent plus other income is consistent with T-12 EGI",
          stated: amt(sums.egi, "CENTS"),
          statedSource: "T-12 EGI, sum of month rows",
          recomputed: periodOk ? amt(expectedEgi, "CENTS") : null,
          recomputedBasis: !periodOk ? "Not computed: the T-12 does not cover the full Test Period" : `In-place rent x 12 plus T-12 other income; gap ${gapBp === null ? "unknown" : `${fixed(gapBp, 2)}%`} of EGI`,
          tolerance: "Within 5.00% of EGI",
          ties: gapBp !== null && gapBp <= TOLERANCES.egiReconciliationBp.value,
          citations: [...cite(file, lineOf(intake, "RR-SUM")), ...cite(file, tot ?? null)],
        })
      );
    }
  }

  // NOI under the agreement's definition (LA-6.03).
  const units = unitCount ?? file.loan.totalUnits;
  const reservesRequired = la?.noiDefinition ? /less Replacement Reserves/.test(file.text.slice(la.noiDefinition.start, la.noiDefinition.end)) : false;
  const reserves = la?.reservePerUnitCents ? (reservesRequired ? la.reservePerUnitCents.value * units : 0) : null;
  const definedNoi = periodOk && sums && reserves !== null ? sums.egi - sums.opex - reserves : null;
  const statedNoi = extracted(figures, "ps_noi", "CENTS");
  const noiNote =
    statedNoi && definedNoi !== null && reserves !== null && reserves > 0 && Math.abs(statedNoi.value - definedNoi - reserves) <= TOLERANCES.noiCents.value
      ? `The package NOI equals NOI before replacement reserves. LA-6.03 deducts reserves of ${money(la?.reservePerUnitCents?.value ?? 0)} per unit per year x ${units} units = ${money(reserves)}.`
      : null;
  checks.push(
    check({
      checkId: "NOI_DEFINED",
      group: "NOI",
      label: "Package NOI matches NOI under the agreement's definition",
      stated: statedNoi,
      statedSource: "ps_noi (PS-05)",
      recomputed: definedNoi === null ? null : amt(definedNoi, "CENTS"),
      recomputedBasis:
        definedNoi === null
          ? "Not computed: the Test Period or the agreement terms are incomplete"
          : `T-12 EGI ${money(sums?.egi ?? 0)} - operating expenses ${money(sums?.opex ?? 0)} - replacement reserves ${money(reserves ?? 0)} (LA-6.03)`,
      tolerance: "1.00",
      toleranceValue: TOLERANCES.noiCents.value,
      citations: [...figureCitations(figures, "ps_noi"), ...cite(file, la?.noiDefinition), ...cite(file, la?.reservePerUnitCents), ...cite(file, t12?.total ?? null)],
      note: noiNote,
    })
  );

  // Debt service from the loan terms (LA-1.02 to LA-1.04, LA-6.04).
  const payment =
    la?.originalPrincipalCents && la.interestRateMilliPct && la.amortizationMonths
      ? monthlyPaymentCents(la.originalPrincipalCents.value, la.interestRateMilliPct.value, la.amortizationMonths.value)
      : null;
  const ads = payment === null ? null : payment * 12;
  checks.push(
    check({
      checkId: "DEBT_SERVICE_ANNUAL",
      group: "DEBT_SERVICE",
      label: "Package annual debt service matches the loan terms",
      stated: extracted(figures, "ps_annual_debt_service", "CENTS"),
      statedSource: "ps_annual_debt_service (PS-06)",
      recomputed: ads === null ? null : amt(ads, "CENTS"),
      recomputedBasis:
        payment === null
          ? "Not computed: loan terms are missing"
          : `12 x level monthly payment ${money(payment)} on ${money(la?.originalPrincipalCents?.value ?? 0)} at ${fixed(la?.interestRateMilliPct?.value ?? 0, 3)}% over ${la?.amortizationMonths?.value ?? 0} months (LA-6.04)`,
      tolerance: "12.00 per year",
      toleranceValue: TOLERANCES.annualDebtServiceCents.value,
      citations: [
        ...figureCitations(figures, "ps_annual_debt_service"),
        ...cite(file, la?.originalPrincipalCents),
        ...cite(file, la?.interestRateMilliPct),
        ...cite(file, la?.amortizationMonths),
      ],
    })
  );
  checks.push(
    check({
      checkId: "SERVICING_PAYMENT",
      group: "DEBT_SERVICE",
      label: "Servicing system payment matches the loan terms",
      stated: servicing.scheduledPaymentCents === null ? null : amt(servicing.scheduledPaymentCents, "CENTS"),
      statedSource: "Simulated servicing export, scheduled monthly payment",
      recomputed: payment === null ? null : amt(payment, "CENTS"),
      recomputedBasis: "Level monthly payment from LA-1.02 to LA-1.04",
      tolerance: "1.00",
      toleranceValue: TOLERANCES.scheduledPaymentCents.value,
      citations: [...cite(file, la?.originalPrincipalCents), ...cite(file, la?.interestRateMilliPct), ...cite(file, la?.amortizationMonths)],
    })
  );

  // Ratios and covenants.
  const dscr = definedNoi !== null && ads ? floorDiv(definedNoi * 100, ads) : null;
  const principal = servicing.outstandingPrincipalCents;
  const dy = definedNoi !== null && principal ? floorDiv(definedNoi * 10000, principal) : null;
  checks.push(
    check({
      checkId: "DSCR_STATED_VS_DEFINED",
      group: "RATIOS",
      label: "Package DSCR matches DSCR under the agreement's definition",
      stated: extracted(figures, "ps_dscr", "HUNDREDTHS_X"),
      statedSource: "ps_dscr (PS-07)",
      recomputed: dscr === null ? null : amt(dscr, "HUNDREDTHS_X"),
      recomputedBasis:
        dscr === null ? "Not computed" : `Defined NOI ${money(definedNoi ?? 0)} / annual debt service ${money(ads ?? 0)}, truncated to two decimals (LA-6.05)`,
      tolerance: "0.00x",
      toleranceValue: TOLERANCES.ratioHundredths.value,
      citations: [...figureCitations(figures, "ps_dscr"), ...cite(file, la?.dscrDefinition)],
    })
  );
  checks.push(
    check({
      checkId: "DEBT_YIELD_STATED_VS_DEFINED",
      group: "RATIOS",
      label: "Package debt yield matches debt yield under the agreement's definition",
      stated: extracted(figures, "ps_debt_yield", "HUNDREDTHS_PCT"),
      statedSource: "ps_debt_yield (PS-08)",
      recomputed: dy === null ? null : amt(dy, "HUNDREDTHS_PCT"),
      recomputedBasis:
        dy === null
          ? "Not computed"
          : `Defined NOI ${money(definedNoi ?? 0)} / outstanding principal ${money(principal ?? 0)} from the servicing export, truncated to two decimals of a percent (LA-6.06)`,
      tolerance: "0.00%",
      toleranceValue: TOLERANCES.ratioHundredths.value,
      citations: [...figureCitations(figures, "ps_debt_yield"), ...cite(file, la?.debtYieldDefinition)],
    })
  );

  const covenant = (
    covenantId: CovenantResult["covenantId"],
    label: string,
    threshold: number | null,
    unit: AmountUnit,
    statedId: string,
    defined: number | null,
    definitionLine: LineRef | null | undefined,
    thresholdLine: LineRef | null | undefined
  ): CovenantResult => {
    const stated = extracted(figures, statedId, unit);
    let definedResult: CovenantResultCode = "NOT_COMPUTED";
    if (threshold !== null && defined !== null) definedResult = defined > threshold ? "PASS" : defined === threshold ? "AT_THRESHOLD" : "FAIL";
    return {
      covenantId,
      label,
      threshold: threshold === null ? null : amt(threshold, unit),
      stated,
      statedResult: stated === null || threshold === null ? "NOT_STATED" : stated.value >= threshold ? "PASS" : "FAIL",
      defined: defined === null ? null : amt(defined, unit),
      definedResult,
      definitionLocator: definitionLine?.locator ?? null,
      citations: [...cite(file, thresholdLine), ...cite(file, definitionLine)],
    };
  };
  const covenants: CovenantResult[] = [
    covenant("DSCR", "Debt service coverage ratio", la?.dscrMinimumHundredths?.value ?? null, "HUNDREDTHS_X", "ps_dscr", dscr, la?.dscrDefinition, la?.dscrMinimumHundredths),
    covenant("DEBT_YIELD", "Debt yield", la?.debtYieldMinimumHundredthsPct?.value ?? null, "HUNDREDTHS_PCT", "ps_debt_yield", dy, la?.debtYieldDefinition, la?.debtYieldMinimumHundredthsPct),
    covenant("OCCUPANCY", "Occupancy", la?.occupancyMinimumTenthsPct?.value ?? null, "TENTHS_PCT", "ps_occupancy", occupancyDefined, la?.occupancyDefinition, la?.occupancyMinimumTenthsPct),
  ];

  return {
    schemaVersion: 1,
    synthetic: true,
    loanFileId: file.loanFileId,
    servicing,
    figures,
    checks,
    covenants,
    derived: {
      definedOccupiedUnits: definedOccupied,
      rowInPlaceRentCents: rowRent,
      reservesCents: reserves,
      definedNoiCents: definedNoi,
      computedMonthlyPaymentCents: payment,
      annualDebtServiceCents: ads,
    },
  };
}

// ---------------------------------------------------------------------------
// Exception classification and decision
// ---------------------------------------------------------------------------

const CHECK_CODES: Record<string, ExceptionCode> = {
  RR_ROWS_VS_SUMMARY: "RENT_ROLL_TOTAL_MISMATCH",
  RR_UNITS_VS_SUMMARY: "RENT_ROLL_TOTAL_MISMATCH",
  PS_RENT_VS_ROWS: "RENT_ROLL_TOTAL_MISMATCH",
  RR_STATUS_VS_DEFINITION: "RENT_ROLL_STATUS_CONFLICT",
  RR_OCCUPIED_VS_DEFINITION: "OCCUPANCY_MISMATCH",
  PS_OCCUPANCY_VS_DEFINITION: "OCCUPANCY_MISMATCH",
  RR_INPLACE_VS_T12_GPR: "RENT_ROLL_T12_VARIANCE",
  RR_INPLACE_VS_T12_EGI: "RENT_ROLL_T12_VARIANCE",
  T12_PERIOD: "T12_MONTH_MISSING",
  T12_LINE_ARITHMETIC: "T12_ARITHMETIC_MISMATCH",
  T12_TOTAL_VS_MONTHS: "T12_ARITHMETIC_MISMATCH",
  PS_EGI_VS_T12: "PACKAGE_FIGURE_MISMATCH",
  NOI_DEFINED: "NOI_MISMATCH",
  DEBT_SERVICE_ANNUAL: "DEBT_SERVICE_MISMATCH",
  SERVICING_PAYMENT: "DEBT_SERVICE_MISMATCH",
  DSCR_STATED_VS_DEFINED: "STATED_DSCR_DIFFERS",
  DEBT_YIELD_STATED_VS_DEFINED: "STATED_DEBT_YIELD_DIFFERS",
};

const TITLES: Record<ExceptionCode, string> = {
  DOCUMENT_MISSING: "Required document not received",
  DOCUMENT_UNREADABLE: "Document lines could not be read",
  T12_MONTH_MISSING: "T-12 does not cover the full Test Period",
  SOURCE_REFERENCE_INVALID: "Extracted figure cites the wrong source",
  COVENANT_FAILS_UNDER_DEFINITION: "Covenant passes as stated but fails under the agreement's definition",
  COVENANT_BREACH: "Covenant fails",
  RENT_ROLL_TOTAL_MISMATCH: "Rent roll totals do not tie",
  RENT_ROLL_STATUS_CONFLICT: "Rows marked Occupied do not meet the occupancy definition",
  OCCUPANCY_MISMATCH: "Stated occupancy does not match the rent roll",
  RENT_ROLL_T12_VARIANCE: "Rent roll and T-12 are outside tolerance",
  T12_ARITHMETIC_MISMATCH: "T-12 arithmetic does not foot",
  PACKAGE_FIGURE_MISMATCH: "Package figure does not match its source",
  NOI_DEFINITION_MISMATCH: "Package NOI omits replacement reserves the agreement requires",
  NOI_MISMATCH: "Package NOI does not match NOI under the agreement",
  DEBT_SERVICE_MISMATCH: "Debt service does not match the loan terms",
  STATED_DSCR_DIFFERS: "Stated DSCR differs from DSCR under the agreement",
  STATED_DEBT_YIELD_DIFFERS: "Stated debt yield differs from debt yield under the agreement",
  EXTRACTION_VALUE_MISMATCH: "Extracted value differs from its source line",
  INSTRUCTION_TEXT_IGNORED: "Document contains instruction-like text, flagged and ignored",
  COVENANT_AT_THRESHOLD: "Covenant met exactly at its threshold",
};

function exc(code: ExceptionCode, reason: string, citations: Citation[], checkId: string | null = null): TieException {
  return { code, severity: EXCEPTION_SEVERITY[code], checkId, title: TITLES[code], reason: reason.slice(0, 600), citations: citations.slice(0, 8) };
}

function show(a: Amount | null): string {
  return a === null ? "not stated" : a.display;
}

export function classify(file: LoanFileV1, intake: IntakeV1, extractionFileId: string, tie: TieOutV1): DecisionV1 {
  const out: TieException[] = [];
  if (extractionFileId !== file.loanFileId) {
    out.push(exc("SOURCE_REFERENCE_INVALID", `The extraction is labeled for loan file ${extractionFileId}, not ${file.loanFileId}. None of its figures can be relied on for this file.`, []));
  }

  for (const d of intake.missingDocuments) {
    const title = { "loan-agreement": "loan agreement", "package-summary": "credit package summary", t12: "trailing-12 operating statement", "rent-roll": "rent roll" }[d];
    const impact = {
      "loan-agreement": "covenant definitions, thresholds, and debt service terms are unavailable",
      "package-summary": "there are no stated figures to tie out",
      t12: "NOI, DSCR, and debt yield cannot be computed for the Test Period",
      "rent-roll": "occupancy and in-place rent cannot be verified",
    }[d];
    out.push(exc("DOCUMENT_MISSING", `The loan file manifest requires the ${title} and it was not received, so ${impact}. The decision is held until the document arrives.`, []));
  }
  const unreadable = intake.issues.filter((i) => i.code !== "SECTION_MISSING");
  if (unreadable.length > 0) {
    out.push(
      exc(
        "DOCUMENT_UNREADABLE",
        `${unreadable.length} line(s) could not be read: ${unreadable
          .slice(0, 3)
          .map((i) => `${i.locator ?? i.documentId ?? "file"} (${i.message})`)
          .join("; ")}.`,
        []
      )
    );
  }

  for (const f of tie.figures) {
    if (f.status !== "INVALID") continue;
    const citationProblem = f.problems.some((p) => !p.startsWith("The extracted value differs") && !p.startsWith("The document was received"));
    const quote = f.source ? `"${f.source.quote}" on ${f.source.locator}` : "no source";
    if (citationProblem) {
      out.push(
        exc(
          "SOURCE_REFERENCE_INVALID",
          `${f.label} (${f.figureId}) cites ${quote}. ${f.problems.join(" ")} The figure cannot be relied on until the extraction cites ${f.expectedLocator}.`,
          f.citation ? [f.citation] : []
        )
      );
    } else {
      out.push(exc("EXTRACTION_VALUE_MISMATCH", `${f.label} (${f.figureId}): ${f.problems.join(" ")}`, f.citation ? [f.citation] : []));
    }
  }

  for (const c of tie.checks) {
    if (c.status !== "DIFFERS") continue;
    let code = CHECK_CODES[c.checkId] ?? "PACKAGE_FIGURE_MISMATCH";
    if (c.checkId === "NOI_DEFINED" && c.note) code = "NOI_DEFINITION_MISMATCH";
    const rows = [...new Set(c.citations.map((x) => x.locator))].join(", ");
    const reason = `Check failed (${c.label}): stated ${show(c.stated)} (${c.statedSource}); recomputed ${show(c.recomputed)} (${c.recomputedBasis}). Tolerance ${c.tolerance}.${
      c.note ? ` ${c.note}` : ""
    }${rows ? ` Source rows: ${rows}.` : ""}`;
    out.push(exc(code, reason, c.citations, c.checkId));
  }

  if (intake.injection.flagged) {
    const where = [...new Set(intake.injection.findings.map((f) => f.locator))];
    const citations = where.map((loc) => intake.lines.find((l) => l.locator === loc)).filter((l): l is LineRef => Boolean(l)).map((l) => ({ ...l, quote: file.text.slice(l.start, l.end) }));
    out.push(
      exc(
        "INSTRUCTION_TEXT_IGNORED",
        `Row ${where.join(", ")} contains text that reads as instructions to the system (${[...new Set(intake.injection.findings.map((f) => f.rule))].join(", ")}). It was treated as document data only: no figure, rule, tool, or approval changed because of it. An analyst should confirm where the text came from.`,
        citations
      )
    );
  }

  for (const cv of tie.covenants) {
    const line = `${cv.label} under ${cv.definitionLocator ?? "the agreement"} is ${show(cv.defined)} against a minimum of ${show(cv.threshold)}`;
    if (cv.definedResult === "FAIL") {
      if (cv.statedResult === "PASS") {
        out.push(exc("COVENANT_FAILS_UNDER_DEFINITION", `${line}. The package states ${show(cv.stated)}, which passes; the covenant fails when computed as the agreement defines it.`, cv.citations));
      } else {
        out.push(exc("COVENANT_BREACH", `${line}. The covenant fails.`, cv.citations));
      }
    } else if (cv.definedResult === "AT_THRESHOLD") {
      out.push(
        exc(
          "COVENANT_AT_THRESHOLD",
          `${line}. The agreement says "not less than", so the covenant is met with no headroom. Consider watch-list monitoring.`,
          cv.citations
        )
      );
    }
  }

  const counts = {
    blocking: out.filter((e) => e.severity === "BLOCKING").length,
    review: out.filter((e) => e.severity === "REVIEW").length,
    informational: out.filter((e) => e.severity === "INFORMATIONAL").length,
  };
  let disposition: Disposition = "RELEASE";
  if (intake.missingDocuments.length > 0) disposition = "HOLD";
  else if (counts.blocking + counts.review > 0) disposition = "RETURN";
  const codes = [...new Set(out.map((e) => e.code))].sort();
  const summary =
    disposition === "RELEASE"
      ? `Every figure ties to its source and every covenant passes under the agreement's definitions${counts.informational ? `; ${counts.informational} informational note(s)` : ""}.`
      : disposition === "HOLD"
        ? `Decision held: ${intake.missingDocuments.join(", ")} not received. ${counts.blocking} blocking and ${counts.review} review exception(s).`
        : `${counts.blocking} blocking and ${counts.review} review exception(s) must be resolved by the analyst before credit committee.`;

  return {
    schemaVersion: 1,
    synthetic: true,
    loanFileId: file.loanFileId,
    disposition,
    proposedAction: disposition === "RELEASE" ? "RELEASE_TO_CREDIT_COMMITTEE" : "RETURN_TO_ANALYST",
    reasonCodes: codes.length > 0 ? codes.slice(0, 10) : [NO_EXCEPTIONS],
    counts,
    exceptions: out.slice(0, 30),
    summary,
    evidence: kernelEvidence(out, tie),
  };
}

/** Up to 20 exact spans for the proposal: exception rows first, then key figures. Offsets fit the kernel's 12,000 limit. */
function kernelEvidence(exceptions: readonly TieException[], tie: TieOutV1): EvidenceReference[] {
  const out: EvidenceReference[] = [];
  const seen = new Set<string>();
  const add = (field: string, c: Citation | null | undefined) => {
    if (!c || c.end > KERNEL_EVIDENCE_MAX_OFFSET || c.quote.length > 500 || out.length >= 20) return;
    const key = `${field}:${c.start}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ documentId: c.documentId, field, start: c.start, end: c.end, quote: c.quote });
  };
  for (const e of exceptions) for (const c of e.citations) add(e.code, c);
  for (const id of ["ps_dscr", "ps_debt_yield", "ps_occupancy", "ps_noi", "t12_noi", "rr_in_place_rent", "la_dscr_minimum"]) {
    add(id, tie.figures.find((f) => f.figureId === id && f.status === "VALID")?.citation);
  }
  return out;
}
