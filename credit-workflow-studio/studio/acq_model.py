"""The acquisition model as an Excel workbook built from formulas.

Inputs (blue) are the document-derived facts and the buyer's assumptions, each
with its source beside it. Every other cell is a formula, so a reader can
change an input and watch the bridge, the loan, the returns and the sensitivity
grid move. Two values are shown but are not inputs, because the sheets are laid
out for a five-year hold: the hold itself and the loan term.

The Python engine in studio/acquisition.py computes the same figures
independently; the tests evaluate these formulas and check the two agree,
including after an input is changed.
"""
from __future__ import annotations

import io
from datetime import datetime

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter as col

from .acquisition import (EXIT_CAP_STEPS, PRICE_STEPS, RECURRING_MIN_MONTHS, T12_CATEGORIES, AcqResult, Loaded,
                          project)
from .evidence import FactSet

BLUE = Font(color="0000FF")
BOLD = Font(bold=True)
HEAD = PatternFill("solid", fgColor="E7E6E6")
USD, USD2, PCT, MULT, INT = '#,##0;[Red](#,##0)', '#,##0.00;[Red](#,##0.00)', '0.00%', '0.00"x"', '#,##0'
YEARS = 6          # five hold years plus the year whose NOI prices the sale


def build_workbook(res: AcqResult, ld: Loaded) -> bytes:
    if res.status != "COMPLETE":
        raise ValueError("The model is built only from a complete underwriting.")
    if res.assumptions.hold_years != YEARS - 1:
        raise ValueError("The workbook is laid out for a five-year hold.")
    wb = Workbook()
    a, t = res.assumptions, res.terms

    def sheet(name: str, widths: list[int]):
        ws = wb.create_sheet(name)
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[col(i)].width = w
        return ws

    def put(ws, ref: str, value, fmt: str | None = None, inp: bool = False, bold: bool = False):
        c = ws[ref]
        c.value = value
        if fmt:
            c.number_format = fmt
        if inp:
            c.font = BLUE
        if bold:
            c.font = BOLD
        return c

    def header(ws, row: int, labels: list[str]):
        for i, label in enumerate(labels, 1):
            c = ws.cell(row=row, column=i, value=label)
            c.font, c.fill = BOLD, HEAD
            c.alignment = Alignment(wrap_text=True, vertical="top")

    occupied = list(res.suites)       # every suite has a rent row, so rent entered for a vacant suite flows through
    overrides = [f"Suite {s.suite}: {o}" for s in occupied for o in s.overrides]

    # ------------------------------------------------------------ Notes
    ws = wb.active
    ws.title = "Notes"
    ws.column_dimensions["A"].width = 120
    notes = [
        "Calder Park Industrial (fictional): acquisition model",
        "Synthetic teaching example. Every party, document and amount is invented.",
        f"Policy {res.policy_version}. Packet {res.packet_name} ({res.packet_hash[:12]}).",
        "Blue cells are inputs: facts read from the package documents and the buyer's assumptions. "
        "Every other number is a formula.",
        "Each rent roll row, lease term and T-12 line names the document and the page or record it came from "
        "(RentRoll columns K and L, T12 column R).",
        f"Year 1 is the twelve months from {res.year1_start}, the assumed closing date. Year-1 expenses are the "
        "T-12 amounts with no step-up.",
        "Each suite pays its governing contract rent until its lease expires (RentRoll columns M to R give the "
        "months of each year under the current lease). After that it is assumed to renew at that rent grown from "
        "year 1, with no downtime, tenant improvements or commissions. This is a screen, not a lease-by-lease "
        "cash flow.",
        "The loan is sized on normalized net cash flow. Free rent after closing is deducted from year-1 cash flow "
        "and shown as a separate coverage line. A seller credit for it is a closing condition and is not in the "
        "sources and uses here.",
        "The hold (five years) and the loan term are shown on Assumptions but are not inputs: the sheets are "
        "laid out for a five-year hold, and the loan term does not enter the sizing.",
        "This model frames a decision. It does not approve a purchase or a loan.",
    ]
    if overrides:
        notes += ["Analyst overrides in this model (not source-validated):"] + overrides
    for i, line in enumerate(notes, 1):
        put(ws, f"A{i}", line, bold=(i == 1))
        ws[f"A{i}"].alignment = Alignment(wrap_text=True)

    # ------------------------------------------------------ Assumptions
    A = sheet("Assumptions", [52, 16, 80])
    header(A, 1, ["Input", "Value", "Source"])
    by_label = {k: ld.by_id.get(v) for k, v in res.term_evidence.items()}

    def src(label: str) -> str:
        f = by_label.get(label)
        return f"{f.locator()}: {f.snippet}" if f else ""
    rows = [   # label, value, format, source, is an input
        ("Purchase price", float(res.asking_price), USD, src("Asking price") + " (asking price; change to test a bid)", True),
        ("Vacancy and credit loss, of rent plus recoveries", float(a.vacancy_pct), PCT, "Buyer assumption", True),
        ("Management fee, of effective gross income", float(a.mgmt_fee_pct), PCT,
         "Buyer assumption. The T-12 fee is used instead when it is higher.", True),
        ("Target going-in cap rate", float(a.target_cap), PCT, "Buyer assumption", True),
        ("Rent growth after a lease expires", float(a.rent_growth), PCT, "Buyer assumption", True),
        ("Expense and recovery growth", float(a.expense_growth), PCT, "Buyer assumption", True),
        ("Exit cap rate", float(a.exit_cap), PCT, "Buyer assumption", True),
        ("Sale costs", float(a.sale_cost_pct), PCT, "Buyer assumption", True),
        ("Closing costs", float(a.closing_cost_pct), PCT, "Buyer assumption", True),
        ("Maximum loan to purchase price", t["max_ltv"], PCT, src("Maximum LTV"), True),
        ("Minimum DSCR", t["min_dscr"], MULT, src("Minimum DSCR"), True),
        ("Minimum debt yield", t["min_debt_yield"], PCT, src("Minimum debt yield"), True),
        ("Interest rate", t["rate"], PCT, src("Interest rate"), True),
        ("Amortization, months", t["amort_months"], INT, src("Amortization"), True),
        ("Loan term, months (shown for reference; not an input)", t["term_months"], INT,
         src("Loan term") + " The loan term does not enter the sizing. It must cover the five-year hold.", False),
        ("Origination fee", t["origination_fee"], PCT, src("Origination fee"), True),
        ("Replacement reserve per SF per year", t["reserve_psf"], USD2, src("Replacement reserve per SF"), True),
        ("Rentable area, SF", float(res.rentable_sf), INT, src("Rentable area"), True),
        ("Free rent after closing (year 1)", float(res.abatement), USD,
         "Abated base rent under the governing lease terms; see RentRoll", True),
        ("Hold, years (fixed; not an input)", a.hold_years, INT,
         "The sheets are laid out for five years. Changing this cell would not change the cash flow columns.", False),
        ("Seller in-place NOI", float(res.om_noi), USD, src("OM in-place NOI"), True),
    ]
    for i, (label, value, fmt, source, is_input) in enumerate(rows, 2):
        put(A, f"A{i}", label)
        put(A, f"B{i}", value, fmt, inp=is_input)
        put(A, f"C{i}", source)
    (PRICE, VAC, MGMT, TCAP, RG, EG, XCAP, SALE, CLOSE, LTV, DSCR, DY, RATE, AMORT, _TERM, FEE, RES, NRA, FREE,
     _HOLD, OMNOI) = (f"Assumptions!$B${i}" for i in range(2, 2 + len(rows)))
    HOLD_MONTHS = str((YEARS - 1) * 12)

    # --------------------------------------------------------- RentRoll
    R = sheet("RentRoll", [8, 38, 10, 16, 16, 16, 14, 14, 16, 40, 60, 80] + [9] * YEARS + [60])
    header(R, 1, ["Suite", "Tenant", "SF", "Rent roll monthly", "Governing lease monthly", "Underwritten annual rent",
                  "Rent roll end", "Lease end", "Result", "Lease source", "Rent roll source", "Lease sources"]
           + [f"Months of year {y} under the current lease" for y in range(1, YEARS + 1)] + ["Analyst overrides"])
    months = project(res, a, YEARS)
    first = 2
    rr_row: dict[str, int] = {}
    for i, s in enumerate(res.suites, first):
        rr_row[s.suite] = i
        put(R, f"A{i}", s.suite)
        put(R, f"B{i}", s.tenant)
        put(R, f"C{i}", float(s.sf or 0), INT, inp=True)
        put(R, f"D{i}", float(s.rr_monthly or 0), USD2, inp=True)
        put(R, f"E{i}", float(s.lease_monthly or 0), USD2, inp=True)
        put(R, f"F{i}", f"=E{i}*12", USD)
        put(R, f"G{i}", s.rr_end.isoformat() if s.rr_end else "")
        put(R, f"H{i}", s.lease_end.isoformat() if s.lease_end else "")
        put(R, f"I{i}", s.status)
        put(R, f"J{i}", s.lease_source)
        put(R, f"K{i}", s.sources.get("Rent roll", ""))
        put(R, f"L{i}", " | ".join(f"{k}: {v}" for k, v in s.sources.items() if k != "Rent roll"))
        for y in range(1, YEARS + 1):
            put(R, f"{col(12 + y)}{i}", months[y - 1]["contract_months"].get(s.suite, 0), INT, inp=True)
        put(R, f"{col(13 + YEARS)}{i}", " | ".join(s.overrides))
    last = first + len(res.suites) - 1
    tot = last + 2
    put(R, f"A{tot}", "Total", bold=True)
    for c_, fmt in (("C", INT), ("D", USD2), ("E", USD2), ("F", USD)):
        put(R, f"{c_}{tot}", f"=SUM({c_}{first}:{c_}{last})", fmt, bold=True)

    # -------------------------------------------------------------- T12
    t12_months = res.t12_months
    T = sheet("T12", [44, 14] + [11] * 12 + [14, 12, 44, 60])
    header(T, 1, ["Line item", "Category"] + t12_months + ["Total", "Months seen", "Treatment", "Source"])
    fs = FactSet(ld.facts)
    grid: dict[str, dict[str, float]] = {}
    recs: dict[str, list[int]] = {}
    cat: dict[str, str] = {}
    fname = ""
    for f in fs.find("t12_line"):
        item = f.attrs["line_item"]
        grid.setdefault(item, {})
        grid[item][f.period] = grid[item].get(f.period, 0.0) + float(f.amount)
        recs.setdefault(item, []).append(f.row)
        cat[item] = f.attrs["category"]
        fname = f.filename
    items = sorted(grid, key=lambda k: (T12_CATEGORIES.index(cat[k]), k))
    trow: dict[str, int] = {}
    for i, item in enumerate(items, 2):
        trow[item] = i
        put(T, f"A{i}", item)
        put(T, f"B{i}", cat[item])
        for j, m in enumerate(t12_months):
            if m in grid[item]:
                put(T, f"{col(3 + j)}{i}", grid[item][m], USD2, inp=True)
        put(T, f"O{i}", f"=SUM(C{i}:N{i})", USD)
        seen = len(grid[item])          # distinct months, the same rule the engine uses
        put(T, f"P{i}", seen, INT)
        one_time = cat[item] == "other_income" and seen < RECURRING_MIN_MONTHS
        put(T, f"Q{i}", f"Excluded as nonrecurring: seen in fewer than {RECURRING_MIN_MONTHS} months" if one_time
            else "Replaced by rent in place and the governing leases (RentRoll)" if cat[item] == "base_rent"
            else "Carried into the underwriting")
        put(T, f"R{i}", f"{fname}, rows {', '.join(str(n) for n in sorted(recs[item]))}")

    def t12_sum(category: str, pick=lambda k: True) -> str:
        refs = [f"T12!$O${trow[k]}" for k in items if cat[k] == category and pick(k)]
        return "+".join(refs) if refs else "0"

    recurring = lambda k: len(grid[k]) >= RECURRING_MIN_MONTHS          # noqa: E731
    is_mgmt = lambda k: "management" in k.lower()                       # noqa: E731

    # --------------------------------------------------------- CashFlow
    C = sheet("CashFlow", [44] + [16] * YEARS)
    header(C, 1, ["Line"] + [f"Year {y}" for y in range(1, YEARS + 1)])
    expenses = [k for k in items if cat[k] == "expense" and not is_mgmt(k)]
    r_suite0 = 2
    r_rent = r_suite0 + len(occupied)
    r_rec, r_oth, r_vac, r_egi = (r_rent + k for k in range(1, 5))
    r_exp0 = r_egi + 1
    r_t12mgmt = r_exp0 + len(expenses)
    r_mgmt = r_t12mgmt + 1
    r_noi, r_res, r_ncf, r_free, r_ds, r_cfad, r_dscr, r_cash = (r_mgmt + k for k in range(1, 9))
    labels = {r_rent: "Base rent (governing leases)", r_rec: "Expense recoveries", r_oth: "Other recurring income",
              r_vac: "Vacancy and credit loss", r_egi: "Effective gross income",
              r_t12mgmt: "Memo: management fee in the T-12, grown (not summed)", r_mgmt: "Management fee",
              r_noi: "Net operating income", r_res: "Replacement reserves", r_ncf: "Net cash flow",
              r_free: "Free rent after closing", r_ds: "Debt service",
              r_cfad: "Cash flow after debt service", r_dscr: "DSCR on normalized net cash flow (rounded down)",
              r_cash: "Cash coverage after free rent (rounded down)"}
    for k, s in enumerate(occupied):
        labels[r_suite0 + k] = f"Rent: Suite {s.suite}"
    for k, e in enumerate(expenses):
        labels[r_exp0 + k] = e
    for r_, label in labels.items():
        put(C, f"A{r_}", label, bold=r_ in (r_rent, r_egi, r_noi, r_ncf, r_cfad))
    for y in range(1, YEARS + 1):
        c_, p_ = col(1 + y), col(y)
        first_year = y == 1
        for k, s in enumerate(occupied):
            i, m = rr_row[s.suite], f"RentRoll!${col(12 + y)}${rr_row[s.suite]}"
            put(C, f"{c_}{r_suite0 + k}", f"=RentRoll!$F${i}*({m}+(12-{m})*(1+{RG})^{y - 1})/12", USD)
        put(C, f"{c_}{r_rent}", f"=SUM({c_}{r_suite0}:{c_}{r_rent - 1})", USD, bold=True)
        put(C, f"{c_}{r_rec}", f"={t12_sum('recoveries')}" if first_year else f"={p_}{r_rec}*(1+{EG})", USD)
        put(C, f"{c_}{r_oth}", f"={t12_sum('other_income', recurring)}" if first_year
            else f"={p_}{r_oth}*(1+{EG})", USD)
        put(C, f"{c_}{r_vac}", f"=-{VAC}*({c_}{r_rent}+{c_}{r_rec})", USD)
        put(C, f"{c_}{r_egi}", f"={c_}{r_rent}+{c_}{r_rec}+{c_}{r_oth}+{c_}{r_vac}", USD, bold=True)
        for k, e in enumerate(expenses):
            rr_ = r_exp0 + k
            put(C, f"{c_}{rr_}", f"=-T12!$O${trow[e]}" if first_year else f"={p_}{rr_}*(1+{EG})", USD)
        put(C, f"{c_}{r_t12mgmt}", f"={t12_sum('expense', is_mgmt)}" if first_year
            else f"={p_}{r_t12mgmt}*(1+{EG})", USD)
        put(C, f"{c_}{r_mgmt}", f"=-MAX({MGMT}*{c_}{r_egi},{c_}{r_t12mgmt})", USD)
        exp_sum = f"SUM({c_}{r_exp0}:{c_}{r_t12mgmt - 1})" if expenses else "0"
        put(C, f"{c_}{r_noi}", f"={c_}{r_egi}+{exp_sum}+{c_}{r_mgmt}", USD, bold=True)
        put(C, f"{c_}{r_res}", f"=-{RES}*{NRA}" if first_year else f"={p_}{r_res}*(1+{EG})", USD)
        put(C, f"{c_}{r_ncf}", f"={c_}{r_noi}+{c_}{r_res}", USD, bold=True)
        if y < YEARS:
            put(C, f"{c_}{r_free}", f"=-{FREE}" if first_year else 0, USD)
            put(C, f"{c_}{r_ds}", "=-Debt!$B$7", USD)
            put(C, f"{c_}{r_cfad}", f"={c_}{r_ncf}+{c_}{r_free}+{c_}{r_ds}", USD, bold=True)
            put(C, f"{c_}{r_dscr}", f"=ROUNDDOWN(-{c_}{r_ncf}/{c_}{r_ds},2)", MULT)
            put(C, f"{c_}{r_cash}", f"=ROUNDDOWN(-({c_}{r_ncf}+{c_}{r_free})/{c_}{r_ds},2)", MULT)
    put(C, f"A{r_cash + 2}", f"Year {YEARS} NOI prices the sale at the end of year {YEARS - 1}. It has no debt lines.")
    NOI1, NCF1, NOI6 = f"CashFlow!$B${r_noi}", f"CashFlow!$B${r_ncf}", f"CashFlow!${col(1 + YEARS)}${r_noi}"

    # ------------------------------------------------------------- Debt
    Dt = sheet("Debt", [44, 18, 18])
    header(Dt, 1, ["Loan sizing", "Underwritten", "Seller NOI"])
    rm = f"({RATE}/12)"
    debt = [
        ("Loan by maximum loan to price", f"={LTV}*{PRICE}", f"={LTV}*{PRICE}", USD),
        ("Loan constant (annual debt service per $1)", f"=PMT({RATE}/12,{AMORT},-1)*12", "=B3", "0.000000"),
        ("Loan by minimum DSCR", f"={NCF1}/{DSCR}/B3", f"=({OMNOI}-{RES}*{NRA})/{DSCR}/C3", USD),
        ("Loan by minimum debt yield", f"={NOI1}/{DY}", f"={OMNOI}/{DY}", USD),
        ("Loan (the lowest of the three)", "=MIN(B2,B4,B5)", "=MIN(C2,C4,C5)", USD),
        ("Annual debt service", "=B6*B3", "=C6*C3", USD),
        ("Loan to price", f"=B6/{PRICE}", f"=C6/{PRICE}", PCT),
        ("DSCR on net cash flow (rounded down)", f"=ROUNDDOWN({NCF1}/B7,2)",
         f"=ROUNDDOWN(({OMNOI}-{RES}*{NRA})/C7,2)", MULT),
        ("Loan balance at exit", f"=B6*(1+{rm})^{HOLD_MONTHS}-(B7/12)*((1+{rm})^{HOLD_MONTHS}-1)/{rm}", None, USD),
        ("Loan proceeds lost to the normalization", "=C6-B6", None, USD),
        ("Additional equity (proceeds lost, less the smaller origination fee)", f"=B11*(1-{FEE})", None, USD),
    ]
    for i, (label, b, c_, fmt) in enumerate(debt, 2):
        put(Dt, f"A{i}", label, bold=(i == 6))
        put(Dt, f"B{i}", b, fmt)
        if c_ is not None:
            put(Dt, f"C{i}", c_, fmt)

    # ----------------------------------------------------------- Bridge
    B = sheet("Bridge", [66, 18, 80])
    header(B, 1, ["Seller NOI to underwritten NOI", "Amount", "Basis"])
    steps = [("Seller in-place NOI", f"={OMNOI}", src("OM in-place NOI")),
             ("Seller NOI to the T-12 total (zero when they agree)",
              f"=({t12_sum('base_rent')}+{t12_sum('recoveries')}+{t12_sum('other_income')}"
              f"-({t12_sum('expense')}))-{OMNOI}", "T12 totals. A difference here is not explained by any document."),
             ("Base rent: T-12 collections to the current rent roll",
              f"=RentRoll!$D${tot}*12-({t12_sum('base_rent')})",
              "The T-12 is history. Underwriting starts from rent in place.")]
    for k in items:
        if cat[k] == "other_income" and not recurring(k):
            steps.append((f"Remove one-time income: {k}", f"=-T12!$O${trow[k]}", f"Seen in {len(grid[k])} of 12 months"))
    for s in occupied:
        i = rr_row[s.suite]
        steps.append((f"Suite {s.suite}: rent roll to the governing lease", f"=RentRoll!$F${i}-RentRoll!$D${i}*12",
                      s.lease_source))
    steps += [("General vacancy and credit loss", f"=CashFlow!$B${r_vac}",
               "Buyer assumption; the T-12 shows collections with no allowance"),
              ("Management fee above the T-12 amount", f"=CashFlow!$B${r_mgmt}+CashFlow!$B${r_t12mgmt}",
               "Buyer assumption, or the T-12 fee when that is higher")]
    for i, (label, formula, basis) in enumerate(steps, 2):
        put(B, f"A{i}", label)
        put(B, f"B{i}", formula, USD)
        put(B, f"C{i}", basis)
    r_ = 2 + len(steps)
    put(B, f"A{r_}", "Underwritten NOI (sum of the steps)", bold=True)
    put(B, f"B{r_}", f"=SUM(B2:B{r_ - 1})", USD, bold=True)
    put(B, f"A{r_ + 1}", "Check: steps less cash-flow NOI (should be zero)")
    put(B, f"B{r_ + 1}", f"=B{r_}-{NOI1}", USD2)

    # ---------------------------------------------------------- Returns
    Rt = sheet("Returns", [44] + [18] * 6)
    header(Rt, 1, ["Returns at the purchase price on Assumptions", "Value"])
    cf = lambda y, row: f"CashFlow!${col(1 + y)}${row}"           # noqa: E731
    ret = [
        ("Purchase price", f"={PRICE}", USD),
        ("Closing costs", f"=B2*{CLOSE}", USD),
        ("Loan", "=Debt!$B$6", USD),
        ("Origination fee", f"=B4*{FEE}", USD),
        ("Equity required", "=B2+B3+B5-B4", USD),
        ("Going-in cap rate", f"={NOI1}/B2", PCT),
        ("Price that delivers the target cap rate", f"={NOI1}/{TCAP}", USD),
        ("Gross sale price at exit", f"={NOI6}/{XCAP}", USD),
        ("Net sale proceeds", f"=B9*(1-{SALE})", USD),
        ("Loan balance at exit", "=Debt!$B$10", USD),
    ]
    for i, (label, f_, fmt) in enumerate(ret, 2):
        put(Rt, f"A{i}", label, bold=(i == 6))
        put(Rt, f"B{i}", f_, fmt)
    header(Rt, 13, ["Cash flows"] + [f"Year {y}" for y in range(0, YEARS)])
    put(Rt, "A14", "Unlevered")
    put(Rt, "A15", "Levered")
    put(Rt, "B14", "=-(B2+B3)", USD)
    put(Rt, "B15", "=-B6", USD)
    for y in range(1, YEARS):
        c_ = col(2 + y)
        tail_u = "+$B$10" if y == YEARS - 1 else ""
        tail_l = "+$B$10-$B$11" if y == YEARS - 1 else ""
        put(Rt, f"{c_}14", f"={cf(y, r_ncf)}+{cf(y, r_free)}{tail_u}", USD)
        put(Rt, f"{c_}15", f"={cf(y, r_cfad)}{tail_l}", USD)
    end = col(1 + YEARS)
    summary = [
        ("Unlevered IRR", f"=IRR(B14:{end}14)", PCT), ("Levered IRR", f"=IRR(B15:{end}15)", PCT),
        ("Equity multiple", f"=SUM(C15:{end}15)/B6", MULT),
        ("Year-1 cash on cash", f"={cf(1, r_cfad)}/B6", PCT),
        ("Average cash on cash", f"=SUM(CashFlow!$B${r_cfad}:${col(YEARS)}${r_cfad})/{YEARS - 1}/B6", PCT),
    ]
    for i, (label, f_, fmt) in enumerate(summary, 17):
        put(Rt, f"A{i}", label, bold=True)
        put(Rt, f"B{i}", f_, fmt)

    # ------------------------------------------------------ Sensitivity
    S = sheet("Sensitivity", [26] + [14] * 12)
    put(S, "A1", "Levered IRR by purchase price (rows) and exit cap rate (columns)", bold=True)
    n_p, n_c = len(PRICE_STEPS), len(EXIT_CAP_STEPS)
    put(S, "A2", "Price / Exit cap", bold=True)
    for j, d in enumerate(EXIT_CAP_STEPS):
        put(S, f"{col(2 + j)}2", f"={XCAP}+({d})", PCT, bold=True)
    calc0 = 4 + n_p + 2                       # first row of the calculation block
    header(S, calc0 - 1, ["Price", "Exit cap", "Loan", "Debt service", "Balance at exit", "Year 0", "Year 1",
                          "Year 2", "Year 3", "Year 4", "Year 5", "Levered IRR"])
    put(S, f"A{calc0 - 2}", "Calculation block: one row per cell of the grid above", bold=True)
    for i, m in enumerate(PRICE_STEPS):
        put(S, f"A{3 + i}", f"={PRICE}*{m}", USD, bold=True)
        for j in range(n_c):
            r_ = calc0 + i * n_c + j
            put(S, f"A{r_}", f"=$A${3 + i}", USD)
            put(S, f"B{r_}", f"={col(2 + j)}$2", PCT)
            put(S, f"C{r_}", f"=MIN({LTV}*A{r_},Debt!$B$4,Debt!$B$5)", USD)
            put(S, f"D{r_}", f"=C{r_}*Debt!$B$3", USD)
            put(S, f"E{r_}", f"=C{r_}*(1+{rm})^{HOLD_MONTHS}-(D{r_}/12)*((1+{rm})^{HOLD_MONTHS}-1)/{rm}", USD)
            put(S, f"F{r_}", f"=-(A{r_}*(1+{CLOSE})+C{r_}*{FEE}-C{r_})", USD)
            for y in range(1, YEARS):
                tail = f"+{NOI6}/B{r_}*(1-{SALE})-E{r_}" if y == YEARS - 1 else ""
                put(S, f"{col(6 + y)}{r_}", f"={cf(y, r_ncf)}+{cf(y, r_free)}-D{r_}{tail}", USD)
            put(S, f"L{r_}", f"=IRR(F{r_}:K{r_})", PCT)
            put(S, f"{col(2 + j)}{3 + i}", f"=L{r_}", PCT)

    wb.properties.creator = "Credit Workflow Studio (synthetic demo)"
    wb.properties.created = wb.properties.modified = datetime(2025, 12, 15)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
