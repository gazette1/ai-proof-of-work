"""The acquisition model as an Excel workbook built from formulas.

Inputs (blue) are the document-derived facts and the buyer's assumptions. Every
other cell is a formula, so a reader can change an input and watch the loan,
returns and sensitivity grid move. The Python engine in studio/acquisition.py
computes the same figures independently; tests/test_acquisition.py evaluates
these formulas and checks the two agree.
"""
from __future__ import annotations

import io
from datetime import datetime

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter as col

from .acquisition import EXIT_CAP_STEPS, PRICE_STEPS, T12_CATEGORIES, AcqResult, Loaded, RECURRING_MIN_MONTHS
from .evidence import FactSet

BLUE = Font(color="0000FF")
BOLD = Font(bold=True)
HEAD = PatternFill("solid", fgColor="E7E6E6")
USD, USD2, PCT, MULT, INT = '#,##0;[Red](#,##0)', '#,##0.00;[Red](#,##0.00)', '0.00%', '0.00"x"', '#,##0'
YEARS = 6          # five hold years plus the year whose NOI prices the sale


def build_workbook(res: AcqResult, ld: Loaded) -> bytes:
    if res.status != "COMPLETE":
        raise ValueError("The model is built only from a complete underwriting.")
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

    # ------------------------------------------------------------ Notes
    ws = wb.active
    ws.title = "Notes"
    ws.column_dimensions["A"].width = 110
    for i, line in enumerate([
        "Calder Park Industrial (fictional): acquisition model",
        "Synthetic teaching example. Every party, document and amount is invented.",
        f"Policy {res.policy_version}. Packet {res.packet_name} ({res.packet_hash[:12]}).",
        "Blue cells are inputs: facts read from the package documents and the buyer's assumptions. "
        "Every other number is a formula.",
        "Rent roll, T-12 and term sheet inputs carry their source in the adjacent column. Suite 100 lease terms "
        "come from a model-assisted abstraction that an analyst reviewed; see the Source column on RentRoll.",
        "Year 1 is the twelve months after the T-12. Year-1 expenses are the T-12 amounts with no step-up.",
        "The projection assumes every lease renews at the grown rent with no downtime or leasing cost. "
        "It is a screen, not a lease-by-lease cash flow.",
        "This model frames a decision. It does not approve a purchase or a loan.",
    ], 1):
        put(ws, f"A{i}", line, bold=(i == 1))
        ws[f"A{i}"].alignment = Alignment(wrap_text=True)

    # ------------------------------------------------------ Assumptions
    A = sheet("Assumptions", [44, 16, 70])
    header(A, 1, ["Input", "Value", "Source"])
    by_label = {k: ld.by_id.get(v) for k, v in res.term_evidence.items()}

    def src(label: str) -> str:
        f = by_label.get(label)
        return f"{f.locator()}: {f.snippet}" if f else ""
    rows = [
        ("Purchase price", float(res.asking_price), USD, src("Asking price") + " (asking price; change to test a bid)"),
        ("Vacancy and credit loss, of rent plus recoveries", float(a.vacancy_pct), PCT, "Buyer assumption"),
        ("Management fee, of effective gross income", float(a.mgmt_fee_pct), PCT, "Buyer assumption"),
        ("Target going-in cap rate", float(a.target_cap), PCT, "Buyer assumption"),
        ("Rent growth", float(a.rent_growth), PCT, "Buyer assumption"),
        ("Expense and recovery growth", float(a.expense_growth), PCT, "Buyer assumption"),
        ("Exit cap rate", float(a.exit_cap), PCT, "Buyer assumption"),
        ("Sale costs", float(a.sale_cost_pct), PCT, "Buyer assumption"),
        ("Closing costs", float(a.closing_cost_pct), PCT, "Buyer assumption"),
        ("Maximum loan to purchase price", t["max_ltv"], PCT, src("Maximum LTV")),
        ("Minimum DSCR", t["min_dscr"], MULT, src("Minimum DSCR")),
        ("Minimum debt yield", t["min_debt_yield"], PCT, src("Minimum debt yield")),
        ("Interest rate", t["rate"], PCT, src("Interest rate")),
        ("Amortization, months", t["amort_months"], INT, src("Amortization")),
        ("Loan term, months", t["term_months"], INT, src("Loan term")),
        ("Origination fee", t["origination_fee"], PCT, src("Origination fee")),
        ("Replacement reserve per SF per year", t["reserve_psf"], USD2, src("Replacement reserve per SF")),
        ("Rentable area, SF", float(res.rentable_sf), INT, src("Rentable area")),
        ("Free rent after closing (year 1)", float(res.abatement), USD, "Suite 100 amendment; see RentRoll"),
        ("Hold, years", a.hold_years, INT, "Buyer assumption. The sheets are laid out for five years."),
        ("Seller in-place NOI", float(res.om_noi), USD, src("OM in-place NOI")),
    ]
    for i, (label, value, fmt, source) in enumerate(rows, 2):
        put(A, f"A{i}", label)
        put(A, f"B{i}", value, fmt, inp=True)
        put(A, f"C{i}", source)
    (PRICE, VAC, MGMT, TCAP, RG, EG, XCAP, SALE, CLOSE, LTV, DSCR, DY, RATE, AMORT, TERM, FEE, RES, NRA, FREE,
     HOLD, OMNOI) = (f"Assumptions!$B${i}" for i in range(2, 2 + len(rows)))

    # --------------------------------------------------------- RentRoll
    R = sheet("RentRoll", [8, 38, 10, 16, 16, 16, 14, 14, 16, 40])
    header(R, 1, ["Suite", "Tenant", "SF", "Rent roll monthly", "Governing lease monthly", "Underwritten annual rent",
                  "Rent roll end", "Lease end", "Result", "Lease source"])
    first = 2
    for i, s in enumerate(res.suites, first):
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
    last = first + len(res.suites) - 1
    tot = last + 2
    put(R, f"A{tot}", "Total", bold=True)
    for c_, fmt in (("C", INT), ("D", USD2), ("E", USD2), ("F", USD)):
        put(R, f"{c_}{tot}", f"=SUM({c_}{first}:{c_}{last})", fmt, bold=True)
    RENT = f"RentRoll!$F${tot}"

    # -------------------------------------------------------------- T12
    months = res.t12_months
    T = sheet("T12", [44, 14] + [11] * 12 + [14, 12, 44])
    header(T, 1, ["Line item", "Category"] + months + ["Total", "Months seen", "Treatment"])
    fs = FactSet(ld.facts)
    grid: dict[str, dict[str, float]] = {}
    cat: dict[str, str] = {}
    for f in fs.find("t12_line"):
        grid.setdefault(f.attrs["line_item"], {})[f.period] = float(f.amount) + grid.get(
            f.attrs["line_item"], {}).get(f.period, 0.0)
        cat[f.attrs["line_item"]] = f.attrs["category"]
    items = sorted(grid, key=lambda k: (T12_CATEGORIES.index(cat[k]), k))
    trow: dict[str, int] = {}
    for i, item in enumerate(items, 2):
        trow[item] = i
        put(T, f"A{i}", item)
        put(T, f"B{i}", cat[item])
        for j, m in enumerate(months):
            if m in grid[item]:
                put(T, f"{col(3 + j)}{i}", grid[item][m], USD2, inp=True)
        put(T, f"O{i}", f"=SUM(C{i}:N{i})", USD)
        seen = len(grid[item])
        put(T, f"P{i}", seen, INT)
        one_time = cat[item] == "other_income" and seen < RECURRING_MIN_MONTHS
        put(T, f"Q{i}", "Excluded as nonrecurring: seen in fewer than "
            f"{RECURRING_MIN_MONTHS} months" if one_time else "Carried into the underwriting"
            if cat[item] != "base_rent" else "Replaced by governing lease rent (RentRoll)")

    def t12_sum(category: str, recurring_only: bool = False) -> str:
        refs = [f"T12!$O${trow[k]}" for k in items if cat[k] == category
                and not (recurring_only and len(grid[k]) < RECURRING_MIN_MONTHS)]
        return "+".join(refs) if refs else "0"

    # --------------------------------------------------------- CashFlow
    C = sheet("CashFlow", [40] + [16] * YEARS)
    header(C, 1, ["Line"] + [f"Year {y}" for y in range(1, YEARS + 1)])
    expenses = [k for k in items if cat[k] == "expense" and "management" not in k.lower()]
    r_rent, r_rec, r_oth, r_vac, r_egi = 2, 3, 4, 5, 6
    r_exp0 = 7
    r_mgmt = r_exp0 + len(expenses)
    r_noi, r_res, r_ncf, r_free, r_ds, r_cfad, r_dscr = (r_mgmt + k for k in range(1, 8))
    labels = {r_rent: "Base rent (governing leases)", r_rec: "Expense recoveries", r_oth: "Other recurring income",
              r_vac: "Vacancy and credit loss", r_egi: "Effective gross income", r_mgmt: "Management fee",
              r_noi: "Net operating income", r_res: "Replacement reserves", r_ncf: "Net cash flow",
              r_free: "Free rent (Suite 100 amendment)", r_ds: "Debt service",
              r_cfad: "Cash flow after debt service", r_dscr: "DSCR"}
    for k, e in enumerate(expenses):
        labels[r_exp0 + k] = e
    for r_, label in labels.items():
        put(C, f"A{r_}", label, bold=r_ in (r_egi, r_noi, r_ncf, r_cfad))
    for y in range(1, YEARS + 1):
        c_, p_ = col(1 + y), col(y)
        first_year = y == 1
        put(C, f"{c_}{r_rent}", f"={RENT}" if first_year else f"={p_}{r_rent}*(1+{RG})", USD)
        put(C, f"{c_}{r_rec}", f"={t12_sum('recoveries')}" if first_year else f"={p_}{r_rec}*(1+{EG})", USD)
        put(C, f"{c_}{r_oth}", f"={t12_sum('other_income', True)}" if first_year else f"={p_}{r_oth}*(1+{EG})", USD)
        put(C, f"{c_}{r_vac}", f"=-{VAC}*({c_}{r_rent}+{c_}{r_rec})", USD)
        put(C, f"{c_}{r_egi}", f"=SUM({c_}{r_rent}:{c_}{r_vac})", USD, bold=True)
        for k, e in enumerate(expenses):
            rr_ = r_exp0 + k
            put(C, f"{c_}{rr_}", f"=-T12!$O${trow[e]}" if first_year else f"={p_}{rr_}*(1+{EG})", USD)
        put(C, f"{c_}{r_mgmt}", f"=-{MGMT}*{c_}{r_egi}", USD)
        put(C, f"{c_}{r_noi}", f"={c_}{r_egi}+SUM({c_}{r_exp0}:{c_}{r_mgmt})", USD, bold=True)
        put(C, f"{c_}{r_res}", f"=-{RES}*{NRA}" if first_year else f"={p_}{r_res}*(1+{EG})", USD)
        put(C, f"{c_}{r_ncf}", f"={c_}{r_noi}+{c_}{r_res}", USD, bold=True)
        if y < YEARS:
            put(C, f"{c_}{r_free}", f"=-{FREE}" if first_year else 0, USD)
            put(C, f"{c_}{r_ds}", "=-Debt!$B$7", USD)
            put(C, f"{c_}{r_cfad}", f"={c_}{r_ncf}+{c_}{r_free}+{c_}{r_ds}", USD, bold=True)
            put(C, f"{c_}{r_dscr}", f"=-{c_}{r_ncf}/{c_}{r_ds}", MULT)
    put(C, f"A{r_dscr + 2}", f"Year {YEARS} NOI prices the sale at the end of year {YEARS - 1}. It has no debt lines.")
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
        ("DSCR on net cash flow", f"={NCF1}/B7", f"=({OMNOI}-{RES}*{NRA})/C7", MULT),
        ("Loan balance at exit", f"=B6*(1+{rm})^({HOLD}*12)-(B7/12)*((1+{rm})^({HOLD}*12)-1)/{rm}", None, USD),
        ("Loan proceeds lost to the normalization", "=C6-B6", None, USD),
    ]
    for i, (label, b, c_, fmt) in enumerate(debt, 2):
        put(Dt, f"A{i}", label, bold=(i == 6))
        put(Dt, f"B{i}", b, fmt)
        if c_ is not None:
            put(Dt, f"C{i}", c_, fmt)

    # ----------------------------------------------------------- Bridge
    B = sheet("Bridge", [62, 18, 70])
    header(B, 1, ["Seller NOI to underwritten NOI", "Amount", "Basis"])
    put(B, "A2", "Seller in-place NOI")
    put(B, "B2", f"={OMNOI}", USD)
    put(B, "C2", src("OM in-place NOI"))
    r_ = 3
    for k in items:
        if cat[k] == "other_income" and len(grid[k]) < RECURRING_MIN_MONTHS:
            put(B, f"A{r_}", f"Remove one-time income: {k}")
            put(B, f"B{r_}", f"=-T12!$O${trow[k]}", USD)
            put(B, f"C{r_}", f"Seen in {len(grid[k])} of 12 months")
            r_ += 1
    for i, s in enumerate(res.suites, first):
        if s.lease_monthly is not None and s.lease_monthly != s.rr_monthly:
            put(B, f"A{r_}", f"Reset Suite {s.suite} rent to the governing lease")
            put(B, f"B{r_}", f"=RentRoll!$F${i}-RentRoll!$D${i}*12", USD)
            put(B, f"C{r_}", s.lease_source)
            r_ += 1
    put(B, f"A{r_}", "General vacancy and credit loss")
    put(B, f"B{r_}", f"=CashFlow!$B${r_vac}", USD)
    put(B, f"C{r_}", "Buyer assumption; the T-12 shows collections with no allowance")
    r_ += 1
    put(B, f"A{r_}", "Management fee")
    put(B, f"B{r_}", f"=CashFlow!$B${r_mgmt}", USD)
    put(B, f"C{r_}", "Buyer assumption; the T-12 shows no management fee")
    r_ += 1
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
        ("Average cash on cash", f"=SUM(CashFlow!$B${r_cfad}:${col(YEARS)}${r_cfad})/{HOLD}/B6", PCT),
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
            put(S, f"E{r_}", f"=C{r_}*(1+{rm})^({HOLD}*12)-(D{r_}/12)*((1+{rm})^({HOLD}*12)-1)/{rm}", USD)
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
