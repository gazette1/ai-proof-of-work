"""Policy DEMO-ACQ-1: acquisition screen for a multi-tenant industrial property.

Reconciles the rent roll to the leases, normalizes the trailing-12-month
operating statement, sizes the loan from the financing term sheet and tests the
asking price against a target going-in cap rate. Fictional teaching policy. It
frames a recommendation for an investment committee. It does not approve a
purchase or a loan.

Rules read the structured documents. A prose lease or amendment is not read by
rules: its terms enter only as analyst-accepted facts from studio/lease_ai.py.
Until they do, the underwritten case is held and only the as-marketed case
(the seller's NOI) is shown, labelled as such.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from decimal import ROUND_DOWN, Decimal
from pathlib import Path

from pydantic import BaseModel, Field

from .evidence import Fact, FactSet, Issue, make_fact_id, usd
from .extract import KV, parse_date, parse_money, parse_ratio, validate_evidence
from .ingest import Packet, SourceDoc, load_packet

POLICY_VERSION = "DEMO-ACQ-1"
PACKAGE = Path(__file__).resolve().parent.parent / "packages" / "05_acquisition.zip"
D0 = Decimal(0)

MONEY, DATE, TEXT, RATIO, PCT, NUMBER = "money", "date", "text", "ratio", "pct", "number"
PDF_FIELDS: dict[str, dict[str, tuple[str, str]]] = {
    "offering_memorandum": {
        "Memorandum date": ("om_date", DATE),
        "Rentable area": ("rentable_sf", NUMBER),
        "Occupancy": ("om_occupancy", PCT),
        "Asking price": ("asking_price", MONEY),
        "In-place NOI": ("om_noi", MONEY),
        "Stated cap rate": ("om_cap_rate", PCT),
        "NOI basis": ("om_noi_basis", TEXT),
        "Suite 100 note": ("om_suite_100_note", TEXT),
    },
    "lease_provisions": {
        "Tenant": ("tenant", TEXT),
        "Suite": ("suite", TEXT),
        "Rentable area": ("rentable_sf", NUMBER),
        "Commencement date": ("commencement_date", DATE),
        "Expiration date": ("expiration_date", DATE),
        "Annual base rent per SF": ("base_rent_psf", MONEY),
        "Monthly base rent": ("monthly_base_rent", MONEY),
        "Expense recovery": ("expense_recovery", TEXT),
        "Tenant termination right": ("termination_option", TEXT),
    },
    "financing_term_sheet": {
        "Term sheet date": ("ts_date", DATE),
        "Maximum loan to purchase price": ("max_ltv", PCT),
        "Minimum DSCR": ("min_dscr", RATIO),
        "Minimum debt yield": ("min_debt_yield", PCT),
        "Interest rate": ("rate", PCT),
        "Amortization months": ("amort_months", NUMBER),
        "Loan term months": ("term_months", NUMBER),
        "Origination fee": ("origination_fee", PCT),
        "Replacement reserve per SF per year": ("reserve_psf", MONEY),
    },
}
T12_CATEGORIES = ("base_rent", "recoveries", "other_income", "expense")
# An other-income line seen in fewer months than this is treated as nonrecurring.
RECURRING_MIN_MONTHS = 3


class Assumptions(BaseModel):
    """The buyer's inputs. Every one is shown, and is a blue input cell in the workbook."""
    vacancy_pct: Decimal = Decimal("0.03")        # general vacancy and credit loss, of base rent plus recoveries
    mgmt_fee_pct: Decimal = Decimal("0.03")       # of effective gross income, imputed when the T-12 shows none
    target_cap: Decimal = Decimal("0.065")        # required going-in cap rate on normalized NOI
    rent_growth: Decimal = Decimal("0.03")
    expense_growth: Decimal = Decimal("0.03")
    exit_cap: Decimal = Decimal("0.07")
    sale_cost_pct: Decimal = Decimal("0.02")
    closing_cost_pct: Decimal = Decimal("0.015")
    hold_years: int = 5
    year1_start: date | None = None               # assumed closing date; default is January 1 after the T-12 ends


# ------------------------------------------------------------------ extract

def _number(raw: str) -> Decimal | None:
    m = re.fullmatch(r"(\d{1,3}(,\d{3})+|\d+)(\.\d+)?(\s*SF)?", raw.strip())
    return Decimal(m.group(0).replace("SF", "").replace(",", "").strip()) if m else None


def _pct(raw: str) -> Decimal | None:
    m = re.fullmatch(r"(\d+(\.\d+)?)%", raw.strip())
    return Decimal(m.group(1)) / 100 if m else None


def _typed(kind: str, raw: str) -> dict:
    if kind == TEXT:
        return {"unit": "text", "text": raw}
    unit, parser, what = {
        MONEY: ("USD", parse_money, "a dollar amount"), RATIO: ("ratio", parse_ratio, "a ratio such as 1.25x"),
        PCT: ("pct", _pct, "a percentage"), NUMBER: ("number", _number, "a number"),
    }.get(kind, ("date", None, "an ISO date"))
    if kind == DATE:
        d = parse_date(raw)
        return {"unit": "date", "day": d} if d else _bad("date", raw, what)
    v = parser(raw)
    return {"unit": unit, "amount": v} if v is not None else _bad(unit, raw, what)


def _bad(unit: str, raw: str, expected: str) -> dict:
    return {"unit": unit, "text": raw, "validation": "failed",
            "validation_note": f"Could not read {raw!r} as {expected}."}


def _extract_pdf(doc: SourceDoc) -> list[Fact]:
    fields = PDF_FIELDS[doc.doc_type]
    drafts = []
    for page_no, page in enumerate(doc.pages, 1):
        for line in page.splitlines():
            m = KV.match(line.strip())
            if m and m.group(1).strip() in fields:
                name, kind = fields[m.group(1).strip()]
                drafts.append({"page": page_no, "snippet": line.strip(), "field": name,
                               **_typed(kind, m.group(2).strip())})
    subject = "property"
    if doc.doc_type == "lease_provisions":
        subject = next((d["text"] for d in drafts if d["field"] == "suite" and d.get("text")), doc.filename)
    return [Fact(fact_id=make_fact_id(doc.digest, d["field"], d["page"], None, d["snippet"]),
                 subject=subject, doc_digest=doc.digest, filename=doc.filename, doc_type=doc.doc_type, **d)
            for d in drafts]


def _csv_fact(doc: SourceDoc, i: int, field: str, subject: str, typed: dict, **kw) -> Fact:
    return Fact(fact_id=make_fact_id(doc.digest, field, None, i + 1, doc.raw_rows[i]), field=field,
                subject=subject, row=i + 1, snippet=doc.raw_rows[i], doc_digest=doc.digest,
                filename=doc.filename, doc_type=doc.doc_type, **typed, **kw)


def _extract_csv(doc: SourceDoc) -> list[Fact]:
    out = []
    for i, r in enumerate(doc.rows):
        if doc.doc_type == "rent_roll":
            typed = _typed(MONEY, r["monthly_base_rent"])
            out.append(_csv_fact(doc, i, "rent_roll_row", r["suite"], typed, period=r["as_of"],
                                 attrs={k: r[k] for k in ("tenant", "sf", "lease_start", "lease_end",
                                                          "annual_base_rent_psf", "recovery_type")}))
        elif doc.doc_type == "t12_monthly":
            typed = _typed(MONEY, r["amount"])
            if typed.get("validation") != "failed":
                typed["text"] = r["line_item"]
            out.append(_csv_fact(doc, i, "t12_line", "property", typed, period=r["month"],
                                 attrs={"category": r["category"], "line_item": r["line_item"]}))
    return out


def extract_facts(packet: Packet) -> tuple[list[Fact], list[Issue]]:
    facts: list[Fact] = []
    seen: set[str] = set()
    for doc in packet.docs:
        if doc.digest in seen:
            continue
        seen.add(doc.digest)
        if doc.kind == "pdf" and doc.doc_type in PDF_FIELDS:
            facts += _extract_pdf(doc)
        elif doc.kind == "csv" and doc.doc_type in ("rent_roll", "t12_monthly"):
            facts += _extract_csv(doc)
    return facts, validate_evidence(packet, facts)


class Loaded(BaseModel):
    model_config = {"arbitrary_types_allowed": True}
    packet: Packet
    facts: list[Fact]
    issues: list[Issue]

    @property
    def by_id(self) -> dict[str, Fact]:
        return {f.fact_id: f for f in self.facts}


def load(path: str | Path = PACKAGE) -> Loaded:
    packet = load_packet(path)
    facts, ev = extract_facts(packet)
    return Loaded(packet=packet, facts=facts, issues=packet.issues + ev)


# ------------------------------------------------------------------- result

class SuiteRow(BaseModel):
    suite: str
    tenant: str = ""
    sf: Decimal | None = None
    rr_psf: Decimal | None = None
    rr_monthly: Decimal | None = None
    rr_end: date | None = None
    lease_source: str = ""                 # "rules", "model, analyst accepted", or why there is none
    lease_psf: Decimal | None = None
    lease_monthly: Decimal | None = None
    lease_end: date | None = None
    uw_annual_rent: Decimal | None = None   # governing lease rent for the next 12 months, before abatement
    status: str = ""                        # TIES | DISAGREES | NOT ABSTRACTED | NO LEASE IN PACKAGE | VACANT
    differences: list[str] = Field(default_factory=list)
    termination: str = ""
    evidence: dict[str, str] = Field(default_factory=dict)     # label -> fact_id
    sources: dict[str, str] = Field(default_factory=dict)      # label -> "file, page or row: source text"
    overrides: list[str] = Field(default_factory=list)         # analyst overrides behind this row


class BridgeStep(BaseModel):
    key: str
    label: str
    amount: Decimal                        # signed change to NOI
    reason: str
    fact_ids: list[str] = Field(default_factory=list)


class LoanSizing(BaseModel):
    basis: str                             # "as marketed" | "underwritten"
    price: Decimal
    noi: Decimal
    ncf: Decimal
    by_ltv: Decimal
    by_dscr: Decimal
    by_debt_yield: Decimal
    loan: Decimal
    binding: str
    ltv: Decimal                           # loan / price, fraction
    annual_debt_service: Decimal
    dscr: Decimal                          # shown rounded down
    debt_yield: Decimal


class Returns(BaseModel):
    label: str
    price: float
    loan: float
    equity: float
    going_in_cap: float
    year1_cash_on_cash: float
    avg_cash_on_cash: float
    unlevered_irr: float | None
    levered_irr: float | None
    equity_multiple: float
    years: list[dict] = Field(default_factory=list)     # per-year lines used by the app and the workbook check
    net_sale_proceeds: float = 0.0
    loan_balance_at_exit: float = 0.0


class AcqResult(BaseModel):
    policy_version: str = POLICY_VERSION
    packet_name: str
    packet_hash: str
    status: str = "INCOMPLETE"
    rentable_sf: Decimal | None = None
    asking_price: Decimal | None = None
    om_noi: Decimal | None = None
    om_cap: Decimal | None = None
    t12_months: list[str] = Field(default_factory=list)
    t12: dict[str, Decimal] = Field(default_factory=dict)      # line item -> 12-month total
    t12_noi: Decimal | None = None
    suites: list[SuiteRow] = Field(default_factory=list)
    checks: list[dict] = Field(default_factory=list)           # tie-outs between documents
    bridge: list[BridgeStep] = Field(default_factory=list)     # OM NOI -> normalized NOI
    uw: dict[str, Decimal] = Field(default_factory=dict)       # year-1 underwriting lines
    normalized_noi: Decimal | None = None
    normalized_ncf: Decimal | None = None
    cap_at_ask: Decimal | None = None
    supportable_price: Decimal | None = None
    as_marketed: LoanSizing | None = None
    underwritten: LoanSizing | None = None
    proceeds_lost: Decimal | None = None
    incremental_equity: Decimal | None = None                  # proceeds lost, net of the smaller origination fee
    abatement: Decimal = D0
    mgmt_actual: Decimal = D0                                  # management fee the T-12 already carries
    year1_start: date | None = None
    returns_at_ask: Returns | None = None
    returns_at_supportable: Returns | None = None
    stress: dict = Field(default_factory=dict)
    recommendation: str = ""
    rationale: list[str] = Field(default_factory=list)
    conditions: list[str] = Field(default_factory=list)
    flags: list[str] = Field(default_factory=list)
    holds: list[str] = Field(default_factory=list)
    assumptions: Assumptions = Field(default_factory=Assumptions)
    term_evidence: dict[str, str] = Field(default_factory=dict)
    terms: dict[str, float] = Field(default_factory=dict)      # term sheet values as plain numbers
    sensitivity: dict = Field(default_factory=dict)            # levered IRR by price and exit cap rate
    supporting_fact_ids: list[str] = Field(default_factory=list)


# -------------------------------------------------------------------- maths

def pct(v: Decimal | float | None, places: int = 2) -> str:
    return "n/a" if v is None else f"{float(v) * 100:.{places}f}%"


def xratio(v: Decimal) -> Decimal:
    return v.quantize(Decimal("0.01"), rounding=ROUND_DOWN)


def loan_constant(rate: float, amort_months: int) -> float:
    """Annual debt service per dollar of loan, monthly payments."""
    r = rate / 12
    return 12 * r / (1 - (1 + r) ** -amort_months)


def loan_balance(loan: float, rate: float, amort_months: int, after_months: int) -> float:
    r = rate / 12
    pmt = loan * r / (1 - (1 + r) ** -amort_months)
    return loan * (1 + r) ** after_months - pmt * ((1 + r) ** after_months - 1) / r


def irr(flows: list[float]) -> float | None:
    """Internal rate of return by bisection. None when the flows never change sign."""
    if not (min(flows) < 0 < max(flows)):
        return None

    def npv(rate: float) -> float:
        return sum(cf / (1 + rate) ** t for t, cf in enumerate(flows))
    lo, hi = -0.99, 10.0
    if npv(lo) * npv(hi) > 0:
        return None
    for _ in range(200):
        mid = (lo + hi) / 2
        if npv(lo) * npv(mid) <= 0:
            hi = mid
        else:
            lo = mid
    return (lo + hi) / 2


def _suite_id(text: str) -> str:
    return re.sub(r"^(suite|unit|space|bay)\s+", "", (text or "").strip(), flags=re.I)


def _same_party(a: str, b: str) -> bool:
    norm = lambda x: re.sub(r"[^a-z0-9]+", " ", (x or "").lower()).strip()      # noqa: E731
    return norm(a) == norm(b)


def contract_months(lease_end: date | None, year_start: date) -> int:
    """Whole months of the twelve starting at year_start that fall on or before lease_end."""
    if lease_end is None:
        return 0
    last_day = (lease_end + timedelta(days=1)).day == 1
    n = (lease_end.year - year_start.year) * 12 + (lease_end.month - year_start.month) + (1 if last_day else 0)
    return max(0, min(12, n))


def _cents(v) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


# ------------------------------------------------------------------- policy

class AcceptedTerms(BaseModel):
    """Governing lease terms for one suite that did not come from the rules parser.
    Built by studio/lease_ai.py from model output an analyst accepted or corrected."""
    suite: str
    source: str                                     # shown in the reconciliation table
    facts: dict[str, Fact]                          # field -> governing fact

    def amount(self, field: str) -> Decimal | None:
        f = self.facts.get(field)
        return f.amount if f else None

    def day(self, field: str) -> date | None:
        f = self.facts.get(field)
        return f.day if f else None


def _months_consecutive(months: list[str]) -> bool:
    try:
        ds = sorted(date.fromisoformat(m + "-01") for m in months)
    except ValueError:
        return False
    for a, b in zip(ds, ds[1:]):
        nxt = (a.replace(day=28) + timedelta(days=4)).replace(day=1)
        if nxt != b:
            return False
    return len(ds) == 12


def run_acquisition(ld: Loaded, accepted: dict[str, AcceptedTerms] | None = None,
                    assumptions: Assumptions | None = None) -> AcqResult:
    a = assumptions or Assumptions()
    accepted = accepted or {}
    packet, fs = ld.packet, FactSet(ld.facts)
    res = AcqResult(packet_name=packet.name, packet_hash=packet.packet_hash, assumptions=a)
    used: list[str] = []

    blocking = [i.message for i in ld.issues if i.blocking]
    blocking += [f"Evidence validation failed at {f.locator()} ({f.field}): {f.validation_note}" for f in fs.failed()]
    for terms in accepted.values():
        blocking += [f"Accepted lease term failed validation at {f.locator()} ({f.field}): {f.validation_note}"
                     for f in terms.facts.values() if f.validation == "failed"]
    if blocking:
        res.status = "BLOCKED: SOURCE VALIDATION FAILED"
        res.holds = blocking + ["No totals, loan sizing or recommendation are asserted."]
        return res

    def one(field: str, doc_type: str, label: str) -> Fact | None:
        f = fs.one(field, doc_type)
        if f:
            res.term_evidence[label] = f.fact_id
            used.append(f.fact_id)
        else:
            res.holds.append(f"{label} is missing, unreadable or stated more than once.")
        return f

    ask, om_noi, om_cap = (one(x, "offering_memorandum", lbl) for x, lbl in (
        ("asking_price", "Asking price"), ("om_noi", "OM in-place NOI"), ("om_cap_rate", "OM stated cap rate")))
    nra = one("rentable_sf", "offering_memorandum", "Rentable area")
    ts = {k: one(k, "financing_term_sheet", lbl) for k, lbl in (
        ("max_ltv", "Maximum LTV"), ("min_dscr", "Minimum DSCR"), ("min_debt_yield", "Minimum debt yield"),
        ("rate", "Interest rate"), ("amort_months", "Amortization"), ("term_months", "Loan term"),
        ("origination_fee", "Origination fee"), ("reserve_psf", "Replacement reserve per SF"))}
    res.asking_price = ask.amount if ask else None
    res.om_noi = om_noi.amount if om_noi else None
    res.om_cap = om_cap.amount if om_cap else None
    res.rentable_sf = nra.amount if nra else None

    # ---- T-12: twelve consecutive months, totals by line
    lines = fs.find("t12_line")
    months = sorted({f.period for f in lines})
    if not lines:
        res.holds.append("The monthly T-12 operating statement is missing.")
    elif not _months_consecutive(months):
        res.holds.append(f"The T-12 does not cover twelve consecutive months ({len(months)} distinct months found).")
    elif any(f.attrs["category"] not in T12_CATEGORIES or f.amount < 0 for f in lines):
        res.holds.append("The T-12 has an unknown category or a negative line.")
    else:
        res.t12_months = months
        res.year1_start = a.year1_start or date(date.fromisoformat(months[-1] + "-01").year + 1, 1, 1)
    by_item: dict[str, list[Fact]] = {}
    for f in lines:
        by_item.setdefault(f.attrs["line_item"], []).append(f)
    cat = {item: fl[0].attrs["category"] for item, fl in by_item.items()}
    res.t12 = {item: sum((f.amount for f in fl), D0) for item, fl in by_item.items()}

    def total(category: str, items: dict[str, Decimal] | None = None) -> Decimal:
        return sum((v for k, v in (items or res.t12).items() if cat[k] == category), D0)

    # ---- rent roll and lease reconciliation
    rr = sorted(fs.find("rent_roll_row"), key=lambda f: f.subject)
    if not rr:
        res.holds.append("The rent roll is missing.")
    lease_docs: dict[str, list[dict[str, Fact]]] = {}
    lease_dups: dict[str, list[str]] = {}
    for doc in packet.of_type("lease_provisions"):
        g: dict[str, Fact] = {}
        dups: set[str] = set()
        for f in fs.facts:
            if f.doc_digest != doc.digest or f.validation == "failed":
                continue
            if f.field in g:
                dups.add(f.field)
            g[f.field] = f
        for k in dups:
            del g[k]
        if "suite" in g:
            lease_docs.setdefault(g["suite"].text, []).append(g)
            if dups:
                lease_dups[g["suite"].text] = sorted(dups)
        else:
            res.holds.append(f"{doc.filename}: the lease summary does not state one suite. It is not used.")
    prose = [d.filename for d in packet.docs if d.doc_type in ("lease_prose", "lease_amendment_prose")]
    seen_suites: set[str] = set()
    for f in rr:
        row = SuiteRow(suite=f.subject, tenant=f.attrs["tenant"], rr_monthly=f.amount,
                       sf=_number(f.attrs["sf"]), rr_psf=parse_money(f.attrs["annual_base_rent_psf"] or "x"),
                       rr_end=parse_date(f.attrs["lease_end"]), evidence={"Rent roll": f.fact_id},
                       sources={"Rent roll": f"{f.locator()}: {f.snippet}"})
        used.append(f.fact_id)
        if f.subject in seen_suites:
            res.holds.append(f"Suite {f.subject} appears more than once on the rent roll.")
        seen_suites.add(f.subject)
        if row.tenant.strip().upper() == "VACANT":
            row.status = "VACANT"
            if row.rr_monthly:
                res.holds.append(f"Suite {row.suite} is marked vacant but shows rent.")
        elif len(lease_docs.get(row.suite, [])) > 1:
            row.status, row.lease_source = "DISAGREES", "more than one lease summary"
            res.holds.append(f"Suite {row.suite} has more than one lease summary page. Neither is used.")
        elif row.suite in lease_docs:
            g = lease_docs[row.suite][0]
            _fill_from_lease(row, "rules", {k: g.get(k) for k in (
                "rentable_sf", "base_rent_psf", "monthly_base_rent", "expiration_date", "termination_option")})
            lease_tenant = g["tenant"].text if g.get("tenant") else ""
            if not _same_party(lease_tenant, row.tenant):
                row.status, row.uw_annual_rent, row.lease_source = "NOT ABSTRACTED", None, "lease is for another tenant"
                res.holds.append(f"Suite {row.suite}: the lease summary names tenant {lease_tenant or 'nothing'!r}; "
                                 f"the rent roll shows {row.tenant!r}. It is not applied.")
            elif row.suite in lease_dups:
                row.status, row.uw_annual_rent = "NOT ABSTRACTED", None
                res.holds.append(f"Suite {row.suite}: the lease summary states {', '.join(lease_dups[row.suite])} "
                                 "more than once. Contradictory lines are not interpreted.")
            elif row.uw_annual_rent is None:
                res.holds.append(f"Suite {row.suite}: the lease summary is incomplete. "
                                 + " ".join(row.differences) + " Request the lease.")
        elif row.suite in accepted:
            t = accepted[row.suite]
            named = t.facts["suite"].text if "suite" in t.facts else ""
            tenant = t.facts["tenant_name"].text if "tenant_name" in t.facts else ""
            if _suite_id(named) != row.suite:
                row.status, row.lease_source = "NOT ABSTRACTED", "abstraction is for another suite"
                res.holds.append(f"Suite {row.suite}: the abstracted lease names suite {named or 'nothing'!r}. "
                                 "It is not applied to this rent roll row.")
            elif not _same_party(tenant, row.tenant):
                row.status, row.lease_source = "NOT ABSTRACTED", "abstraction is for another tenant"
                res.holds.append(f"Suite {row.suite}: the abstracted lease names tenant {tenant or 'nothing'!r}; "
                                 f"the rent roll shows {row.tenant!r}. It is not applied.")
            else:
                _fill_from_lease(row, t.source, t.facts)
                if row.uw_annual_rent is None:
                    res.holds.append(f"Suite {row.suite}: the abstracted lease terms are incomplete. "
                                     + " ".join(row.differences))
                start = t.day("rent_effective_date")
                if start and res.year1_start and start > res.year1_start:
                    res.holds.append(f"Suite {row.suite}: the amended rent starts {start}, after year 1 begins on "
                                     f"{res.year1_start}. A rent change inside year 1 is not modeled.")
        else:
            row.status = "NOT ABSTRACTED" if prose and row.suite == "100" else "NO LEASE IN PACKAGE"
            row.lease_source = ("prose lease in package; the rules parser does not read it" if prose and
                                row.suite == "100" else "none")
            res.holds.append(
                f"Suite {row.suite} ({row.tenant}): no governing lease terms. "
                + ("The package holds a prose lease" + (" and amendment" if len(prose) > 1 else "")
                   + f" ({', '.join(prose)}). Abstract and accept the terms before underwriting."
                   if row.lease_source.startswith("prose") else "Request the lease."))
        used += [v for k, v in row.evidence.items() if k != "Rent roll"]
        res.suites.append(row)

    # ---- document tie-outs
    if res.t12_months and res.om_noi is not None:
        res.t12_noi = (total("base_rent") + total("recoveries") + total("other_income") - total("expense"))
        res.checks.append({"check": "OM in-place NOI against the T-12", "left": usd(res.om_noi),
                           "right": usd(res.t12_noi),
                           "result": "TIES" if res.om_noi == res.t12_noi else "DISAGREES",
                           "note": "The seller's NOI is the unadjusted T-12, including any one-time items."
                           if res.om_noi == res.t12_noi else "The OM NOI is not the T-12 total."})
    if rr and res.t12_months:
        rr_annual = sum((f.amount for f in rr), D0) * 12
        res.checks.append({"check": "Rent roll annualized base rent against T-12 base rent",
                           "left": usd(rr_annual), "right": usd(total("base_rent")),
                           "result": "TIES" if rr_annual == total("base_rent") else "DISAGREES",
                           "note": "The rent roll matches what was collected. It says nothing about rent "
                                   "that changes after its date."})
    if rr and res.rentable_sf is not None:
        rr_sf = sum((r.sf or D0 for r in res.suites), D0)
        res.checks.append({"check": "Rent roll area against OM rentable area", "left": f"{rr_sf:,.0f} SF",
                           "right": f"{res.rentable_sf:,.0f} SF",
                           "result": "TIES" if rr_sf == res.rentable_sf else "DISAGREES", "note": ""})

    # ---- as-marketed loan sizing: what the seller's NOI would support
    have_terms = all(ts.values()) and ask is not None and nra is not None
    if have_terms:
        bad = [lbl for k, lbl in (("rate", "interest rate"), ("min_dscr", "minimum DSCR"),
                                  ("min_debt_yield", "minimum debt yield"), ("max_ltv", "maximum loan to price"),
                                  ("amort_months", "amortization")) if ts[k].amount <= 0]
        if ask.amount <= 0 or nra.amount <= 0:
            bad.append("asking price or rentable area")
        if bad:
            res.holds.append("The term sheet or offering values are not usable (zero or negative): "
                             + ", ".join(bad) + ". No loan is sized.")
            have_terms = False
        elif ts["term_months"].amount < a.hold_years * 12:
            res.holds.append(f"The loan matures after {ts['term_months'].amount:,.0f} months, inside the "
                             f"{a.hold_years}-year hold. A refinance or payoff is not modeled, so no loan or return "
                             "is asserted.")
            have_terms = False
    reserve = (ts["reserve_psf"].amount * nra.amount) if have_terms else None
    if have_terms:
        res.terms = {k: float(f.amount) for k, f in ts.items()}
    if have_terms and res.om_noi is not None:
        res.as_marketed = _size("as marketed", ask.amount, res.om_noi, res.om_noi - reserve, ts)

    if res.holds or not have_terms or not res.t12_months:
        res.status = "HOLD"
        res.recommendation = "NO RECOMMENDATION"
        res.rationale = ["The underwritten case is held until the items below are resolved. The as-marketed "
                         "figures rest on the seller's NOI and are shown for comparison only."]
        res.supporting_fact_ids = list(dict.fromkeys(used))
        return res

    # ---- normalization bridge: OM NOI -> underwritten NOI
    occupied = [r for r in res.suites if r.status != "VACANT"]
    uw_rent = sum((r.uw_annual_rent for r in occupied), D0)
    t12_rent, recov, opex = total("base_rent"), total("recoveries"), total("expense")
    steps: list[BridgeStep] = []
    if res.t12_noi != res.om_noi:
        steps.append(BridgeStep(
            key="om_vs_t12", label="Seller NOI differs from the T-12 total", amount=res.t12_noi - res.om_noi,
            reason=f"The offering memorandum states {usd(res.om_noi)}; the monthly statement totals "
                   f"{usd(res.t12_noi)}. The difference is not explained by any document. The bridge continues "
                   "from the T-12.", fact_ids=[om_noi.fact_id]))
        res.flags.append(f"Seller NOI of {usd(res.om_noi)} does not equal the T-12 total of {usd(res.t12_noi)}. "
                         "Ask the seller to reconcile it.")
    rr_annual_total = sum((r.rr_monthly or D0 for r in res.suites), D0) * 12
    if rr_annual_total != t12_rent:
        steps.append(BridgeStep(
            key="t12_to_rent_roll", label="Move base rent from T-12 collections to the current rent roll",
            amount=rr_annual_total - t12_rent,
            reason=f"The T-12 shows {usd(t12_rent)} collected; the rent roll annualizes to {usd(rr_annual_total)}. "
                   "The T-12 is history. Underwriting starts from rent in place.",
            fact_ids=[f.fact_id for f in rr]))
    months_seen = {k: len({f.period for f in fl}) for k, fl in by_item.items()}
    one_time = {k: v for k, v in res.t12.items()
                if cat[k] == "other_income" and months_seen[k] < RECURRING_MIN_MONTHS}
    recurring_other = total("other_income") - sum(one_time.values(), D0)
    for k, v in one_time.items():
        steps.append(BridgeStep(key="one_time", label=f"Remove one-time income: {k}", amount=-v,
                                reason=f"Seen in {months_seen[k]} of 12 months. Fewer than "
                                       f"{RECURRING_MIN_MONTHS} months is treated as nonrecurring.",
                                fact_ids=[f.fact_id for f in by_item[k]]))
    for r in occupied:
        delta = r.uw_annual_rent - (r.rr_monthly or D0) * 12
        if delta:
            steps.append(BridgeStep(
                key=f"rent_{r.suite}", label=f"Reset Suite {r.suite} rent to the governing lease",
                amount=delta, fact_ids=list(r.evidence.values()),
                reason=f"Rent roll {usd(r.rr_monthly)} a month; governing lease terms {usd(r.lease_monthly)} "
                       f"a month ({r.lease_source})."))
    gross = uw_rent + recov + recurring_other
    vacancy = _cents(a.vacancy_pct * (uw_rent + recov))
    steps.append(BridgeStep(key="vacancy", label=f"General vacancy and credit loss at {pct(a.vacancy_pct)}",
                            amount=-vacancy, reason="Buyer assumption on base rent plus recoveries. "
                                                    "The T-12 shows collections with no allowance."))
    egi = gross - vacancy
    mgmt_items = {k: v for k, v in res.t12.items() if cat[k] == "expense" and "management" in k.lower()}
    mgmt_actual = sum(mgmt_items.values(), D0)
    mgmt_uw = max(mgmt_actual, _cents(a.mgmt_fee_pct * egi))
    if mgmt_uw != mgmt_actual:
        steps.append(BridgeStep(
            key="mgmt", label=f"Management fee at {pct(a.mgmt_fee_pct)} of effective gross income",
            amount=-(mgmt_uw - mgmt_actual),
            reason=("The T-12 shows no management fee." if not mgmt_items else
                    f"The T-12 fee of {usd(mgmt_actual)} is below the assumption.")
                   + " A buyer pays a third-party manager."))
    other_opex = opex - mgmt_actual
    noi = egi - other_opex - mgmt_uw
    res.bridge = steps
    res.uw = {"Base rent (governing leases)": uw_rent, "Expense recoveries": recov,
              "Other recurring income": recurring_other, "Vacancy and credit loss": -vacancy,
              "Effective gross income": egi,
              **{f"Expense: {k}": -v for k, v in res.t12.items() if cat[k] == "expense" and k not in mgmt_items},
              "Expense: Management fee": -mgmt_uw, "Net operating income": noi,
              "Replacement reserves": -reserve, "Net cash flow": noi - reserve}
    res.normalized_noi, res.normalized_ncf, res.mgmt_actual = noi, noi - reserve, mgmt_actual
    if res.om_noi + sum((s.amount for s in steps), D0) != noi:      # the bridge must close, or nothing is asserted
        res.status, res.recommendation = "HOLD", "NO RECOMMENDATION"
        res.holds.append("The bridge from the seller's NOI does not close to underwritten NOI. No result is asserted.")
        res.normalized_noi = res.normalized_ncf = None
        return res

    # ---- price and loan
    res.cap_at_ask = noi / ask.amount
    res.supportable_price = _cents(noi / a.target_cap)
    res.underwritten = _size("underwritten", ask.amount, noi, noi - reserve, ts)
    res.proceeds_lost = res.as_marketed.loan - res.underwritten.loan
    res.incremental_equity = _cents(res.proceeds_lost * (1 - ts["origination_fee"].amount))

    # ---- lease risk carried into the cash flow and the flags
    exit_year = date(res.year1_start.year + a.hold_years, res.year1_start.month, 1)
    for r in occupied:
        t = accepted.get(r.suite)
        total_ab = t.amount("abatement_total") if t else None
        ab = total_ab
        if total_ab:
            n, first = t.amount("abatement_months"), t.day("rent_effective_date")
            if n and first and n == n.to_integral_value() and n > 0:
                # the abated months run from the date the amended rent starts
                per, after = total_ab / n, 0
                for i in range(int(n)):
                    m = date(first.year + (first.month - 1 + i) // 12, (first.month - 1 + i) % 12 + 1, 1)
                    after += m >= res.year1_start
                ab = _cents(per * after)
                if after < n:
                    res.flags.append(f"Suite {r.suite}: {int(n) - after} of the {int(n)} abated months fall before "
                                     f"closing on {res.year1_start}; only {usd(ab)} of the {usd(total_ab)} "
                                     "abatement is deducted after it.")
            else:
                res.flags.append(f"Suite {r.suite}: the abated months are not dated in the accepted terms. The full "
                                 f"{usd(total_ab)} is assumed to fall after closing.")
        if ab:
            res.abatement += ab
            res.flags.append(f"Suite {r.suite}: {usd(ab)} of base rent is abated after closing. It is deducted "
                             "from year-1 cash flow and is not in normalized NOI.")
            res.conditions.append(f"Seller credit at closing for the {usd(ab)} of abated Suite {r.suite} rent.")
        if r.differences:
            res.flags.append(f"Suite {r.suite}: rent roll and lease disagree. " + " ".join(r.differences))
        if r.termination and r.termination.lower() != "none":
            res.flags.append(f"Suite {r.suite}: tenant termination right. {r.termination}")

    rolling = sorted((r for r in occupied if r.lease_end and r.lease_end < exit_year), key=lambda r: r.lease_end)
    if rolling:
        sf = sum((r.sf for r in rolling), D0)
        res.flags.append(
            f"Lease rollover inside the {a.hold_years}-year hold: "
            + ", ".join(f"Suite {r.suite} ({r.lease_end.year})" for r in rolling)
            + f". That is {sf:,.0f} SF, {pct(sf / res.rentable_sf, 1)} of the property. The projection assumes "
              "every lease renews at the grown rent with no downtime or leasing cost.")
    res.returns_at_ask = _returns("At the asking price", float(ask.amount), res, a)
    res.returns_at_supportable = _returns("At the supportable price", float(res.supportable_price), res, a)
    res.sensitivity = sensitivity(res, a)
    y1 = res.returns_at_ask.years[0]
    if res.abatement:
        res.flags.append(
            f"Year-1 cash coverage after the abated rent is {y1['cash_dscr']:.2f}x, against {y1['dscr']:.2f}x on "
            "normalized net cash flow. The loan is sized on the normalized figure. The seller credit is a closing "
            "condition and is not in the modeled sources and uses.")
    _stress(res, accepted, a)

    # ---- recommendation
    gap = ask.amount - res.supportable_price
    res.rationale = [
        f"Normalized NOI is {usd(noi)}, {usd(res.om_noi - noi)} below the seller's {usd(res.om_noi)}.",
        f"At the {usd(ask.amount)} asking price the going-in cap rate is {pct(res.cap_at_ask)} against a "
        f"{pct(a.target_cap)} target.",
        f"The price that delivers the target on normalized NOI is {usd(res.supportable_price)}, "
        f"{usd(gap)} ({pct(gap / ask.amount, 1)}) below the ask." if gap > 0 else
        f"The asking price is at or below the {usd(res.supportable_price)} the target cap rate supports.",
        f"At the ask the loan is limited by {res.underwritten.binding} to {usd(res.underwritten.loan)} "
        f"({pct(res.underwritten.ltv, 1)} of price). The seller's NOI would support "
        f"{usd(res.as_marketed.loan)}. Proceeds are {usd(res.proceeds_lost)} lower, which after the smaller "
        f"origination fee is {usd(res.incremental_equity)} of additional equity.",
    ]
    if res.cap_at_ask >= a.target_cap:
        res.recommendation = "PROCEED TO COMMITTEE AT THE ASKING PRICE"
    elif res.supportable_price >= ask.amount * Decimal("0.80"):
        res.recommendation = "REPRICE"
    else:
        res.recommendation = "PASS AT THIS PRICING"
    res.conditions += [f"Tenant estoppel for Suite {r.suite} confirming the amended terms."
                       for r in occupied if r.suite in accepted]
    res.conditions += [f"Updated rent roll that agrees with the Suite {r.suite} lease." for r in occupied
                       if r.differences]
    res.status = "COMPLETE"
    res.supporting_fact_ids = list(dict.fromkeys(used))
    return res


def _fill_from_lease(row: SuiteRow, source: str, g: dict[str, Fact | None]) -> None:
    need = ("rentable_sf", "base_rent_psf", "monthly_base_rent", "expiration_date")
    row.lease_source = source
    for label, k in (("Lease area", "rentable_sf"), ("Lease rent per SF", "base_rent_psf"),
                     ("Lease monthly rent", "monthly_base_rent"), ("Lease expiration", "expiration_date"),
                     ("Termination right", "termination_option"), ("Rent abatement", "abatement_total")):
        if g.get(k):
            row.evidence[label] = g[k].fact_id
            row.sources[label] = f"{g[k].locator()}: {g[k].snippet}"
            if g[k].validation == "unvalidated":
                row.overrides.append(f"{label}: {g[k].provenance}")
    if any(not g.get(k) for k in need):
        row.status = "NOT ABSTRACTED"
        row.differences.append("The lease terms are incomplete: area, rent or expiration is missing.")
        return
    row.lease_psf, row.lease_monthly = g["base_rent_psf"].amount, g["monthly_base_rent"].amount
    row.lease_end = g["expiration_date"].day
    row.termination = (g["termination_option"].text or "") if g.get("termination_option") else ""
    row.uw_annual_rent = row.lease_monthly * 12
    if g["rentable_sf"].amount != row.sf:
        row.differences.append(f"Area: rent roll {row.sf:,.0f} SF, lease {g['rentable_sf'].amount:,.0f} SF.")
    if row.lease_psf * g["rentable_sf"].amount != row.lease_monthly * 12:
        row.differences.append("The lease's monthly rent does not equal its rate per SF times its area.")
    if row.lease_monthly != row.rr_monthly:
        row.differences.append(f"Monthly rent: rent roll {usd(row.rr_monthly)}, lease {usd(row.lease_monthly)}.")
    if row.lease_end != row.rr_end:
        row.differences.append(f"Expiration: rent roll {row.rr_end}, lease {row.lease_end}.")
    row.status = "DISAGREES" if row.differences else "TIES"


def _size(basis: str, price: Decimal, noi: Decimal, ncf: Decimal, ts: dict[str, Fact]) -> LoanSizing:
    k = Decimal(str(loan_constant(float(ts["rate"].amount), int(ts["amort_months"].amount))))
    by = {"maximum loan to price": price * ts["max_ltv"].amount,
          "minimum DSCR": ncf / ts["min_dscr"].amount / k,
          "minimum debt yield": noi / ts["min_debt_yield"].amount}
    binding = min(by, key=by.get)
    loan = _cents(by[binding])
    ds = _cents(loan * k)
    return LoanSizing(basis=basis, price=price, noi=noi, ncf=ncf, by_ltv=_cents(by["maximum loan to price"]),
                      by_dscr=_cents(by["minimum DSCR"]), by_debt_yield=_cents(by["minimum debt yield"]),
                      loan=loan, binding=binding, ltv=loan / price, annual_debt_service=ds,
                      dscr=xratio((ncf / ds).quantize(Decimal("0.0001"))), debt_yield=noi / loan)


def project(res: AcqResult, a: Assumptions, years: int) -> list[dict]:
    """Year-by-year lines. Year 1 equals the normalized underwriting. Each suite pays its
    governing contract rent until its lease expires, then that rent grown from year 1.
    The workbook rebuilds the same lines as formulas."""
    u = res.uw
    rec0, oth0 = float(u["Expense recoveries"]), float(u["Other recurring income"])
    exp0 = {k: -float(v) for k, v in u.items() if k.startswith("Expense: ") and k != "Expense: Management fee"}
    res0, mgmt0 = -float(u["Replacement reserves"]), float(res.mgmt_actual)
    g, e, v, m = (float(x) for x in (a.rent_growth, a.expense_growth, a.vacancy_pct, a.mgmt_fee_pct))
    occupied = [r for r in res.suites if r.status != "VACANT"]
    out = []
    for t in range(1, years + 1):
        start = date(res.year1_start.year + t - 1, res.year1_start.month, 1)
        months = {r.suite: contract_months(r.lease_end, start) for r in occupied}
        suite_rent = {r.suite: float(r.uw_annual_rent) * (months[r.suite] + (12 - months[r.suite])
                                                          * (1 + g) ** (t - 1)) / 12 for r in occupied}
        rent = sum(suite_rent.values())
        rec, oth = rec0 * (1 + e) ** (t - 1), oth0 * (1 + e) ** (t - 1)
        vac = v * (rent + rec)
        egi = rent + rec + oth - vac
        opex = sum(exp0.values()) * (1 + e) ** (t - 1)
        mgmt = max(m * egi, mgmt0 * (1 + e) ** (t - 1))
        noi = egi - opex - mgmt
        reserves = res0 * (1 + e) ** (t - 1)
        out.append({"year": t, "base_rent": rent, "suite_rent": suite_rent, "contract_months": months,
                    "recoveries": rec, "other": oth, "vacancy": vac, "egi": egi, "opex": opex, "mgmt": mgmt,
                    "noi": noi, "reserves": reserves, "ncf": noi - reserves,
                    "abatement": float(res.abatement) if t == 1 else 0.0})
    return out


def _returns(label: str, price: float, res: AcqResult, a: Assumptions, exit_cap: float | None = None) -> Returns:
    n, t = a.hold_years, res.terms
    yrs = project(res, a, n + 1)
    rate, amort = t["rate"], int(t["amort_months"])
    k = loan_constant(rate, amort)
    noi1, ncf1 = yrs[0]["noi"], yrs[0]["ncf"]
    loan = min(price * t["max_ltv"], ncf1 / t["min_dscr"] / k, noi1 / t["min_debt_yield"])
    ds = loan * k
    cost = price * (1 + float(a.closing_cost_pct))
    equity = cost + loan * t["origination_fee"] - loan
    sale = yrs[n]["noi"] / (exit_cap or float(a.exit_cap)) * (1 - float(a.sale_cost_pct))
    bal = loan_balance(loan, rate, amort, 12 * n)
    lev, unlev, lines = [-equity], [-cost], []
    for y in yrs[:n]:
        cf_u = y["ncf"] - y["abatement"]
        cf_l = cf_u - ds
        if y["year"] == n:
            cf_u, cf_l = cf_u + sale, cf_l + sale - bal
        unlev.append(cf_u)
        lev.append(cf_l)
        lines.append({**y, "debt_service": ds, "cash_flow_after_debt": y["ncf"] - y["abatement"] - ds,
                      "dscr": y["ncf"] / ds, "cash_dscr": (y["ncf"] - y["abatement"]) / ds})
    ops = [x["cash_flow_after_debt"] for x in lines]
    return Returns(label=label, price=price, loan=loan, equity=equity, going_in_cap=noi1 / price,
                   year1_cash_on_cash=ops[0] / equity, avg_cash_on_cash=sum(ops) / n / equity,
                   unlevered_irr=irr(unlev), levered_irr=irr(lev),
                   equity_multiple=sum(lev[1:]) / equity, years=lines, net_sale_proceeds=sale,
                   loan_balance_at_exit=bal)


PRICE_STEPS = (0.80, 0.85, 0.90, 0.95, 1.00)             # of the asking price
EXIT_CAP_STEPS = (-0.0050, -0.0025, 0.0, 0.0025, 0.0050)  # around the assumed exit cap rate


def sensitivity(res: AcqResult, a: Assumptions) -> dict:
    """Levered IRR across purchase price and exit cap rate. The workbook builds the same grid in formulas."""
    ask = float(res.asking_price)
    prices = [ask * m for m in PRICE_STEPS]
    caps = [float(a.exit_cap) + d for d in EXIT_CAP_STEPS]
    return {"prices": prices, "exit_caps": caps,
            "levered_irr": [[_returns("", p, res, a, c).levered_irr for c in caps] for p in prices]}


def _stress(res: AcqResult, accepted: dict[str, AcceptedTerms], a: Assumptions) -> None:
    """If a tenant with a termination right leaves, what covers the debt? The lost
    income is that suite's rent and its share of recoveries, net of the vacancy
    allowance and management fee already taken on it."""
    lines = res.returns_at_ask.years
    start_year = res.year1_start.year                                         # year 1 of the projection
    occupied_sf = sum((r.sf for r in res.suites if r.status != "VACANT"), D0)
    for r in res.suites:
        t = accepted.get(r.suite)
        when = t.day("termination_effective_date") if t else None
        if not when:
            continue
        t_idx = when.year + 2 - start_year          # index of the first full year without the tenant
        if not (1 <= t_idx <= len(lines)):
            continue
        y = lines[t_idx - 1]
        egi_lost = (y["suite_rent"][r.suite] + y["recoveries"] * float(r.sf / occupied_sf)) \
            * (1 - float(a.vacancy_pct))
        floor = float(res.mgmt_actual) * (1 + float(a.expense_growth)) ** (t_idx - 1)
        mgmt_after = max(float(a.mgmt_fee_pct) * (y["egi"] - egi_lost), floor)
        lost = egi_lost - (y["mgmt"] - mgmt_after)          # the fee falls only as far as the T-12 floor allows
        res.stress = {"suite": r.suite, "termination_date": when.isoformat(), "year": t_idx,
                      "share_of_area": float(r.sf / res.rentable_sf),
                      "share_of_base_rent": float(r.uw_annual_rent / res.uw["Base rent (governing leases)"]),
                      "lost_noi": lost, "ncf": y["ncf"], "stressed_ncf": y["ncf"] - lost,
                      "debt_service": y["debt_service"], "base_dscr": y["dscr"],
                      "stressed_dscr": (y["ncf"] - lost) / y["debt_service"]}
        res.flags.append(
            f"If Suite {r.suite} terminates on {when}, year-{t_idx} DSCR on the sized loan falls from "
            f"{y['dscr']:.2f}x to {res.stress['stressed_dscr']:.2f}x with the space vacant "
            f"({pct(res.stress['share_of_area'], 1)} of area, {pct(res.stress['share_of_base_rent'], 1)} of base rent).")
        return


# ------------------------------------------------------------------ exports

def ic_brief(res: AcqResult, facts: dict[str, Fact], reviewer_notes: list[str] | None = None) -> str:
    """A short investment committee brief. Every figure cites its source or names
    the assumption it rests on."""
    def cite(fid: str | None) -> str:
        f = facts.get(fid or "")
        return f"{f.locator()}: \"{f.snippet}\" [{f.provenance}]" if f else "no source"

    a = res.assumptions
    out = ["# Investment committee brief: Calder Park Industrial (fictional)", "",
           "Synthetic teaching example. All parties, documents and amounts are invented.",
           f"Policy {res.policy_version}. Packet {res.packet_name} ({res.packet_hash[:12]}). Status: {res.status}.",
           "", f"## Recommendation: {res.recommendation}", ""] + [f"- {x}" for x in res.rationale]
    if res.status != "COMPLETE":
        out += ["", "## Open items", ""] + [f"- {h}" for h in res.holds]
        return "\n".join(out)
    out += ["", "Conditions:", ""] + [f"- {c}" for c in res.conditions]
    out += ["", "## Seller NOI to underwritten NOI", "", "| Step | Amount | Basis |", "| --- | ---: | --- |",
            f"| Seller in-place NOI | {usd(res.om_noi)} | {cite(res.term_evidence.get('OM in-place NOI'))} |"]
    out += [f"| {s.label} | {usd(s.amount)} | {s.reason} |" for s in res.bridge]
    out += [f"| **Normalized NOI** | **{usd(res.normalized_noi)}** | Year-1 underwriting |", "",
            "## Rent roll against the leases", "",
            "| Suite | Tenant | SF | Rent roll monthly | Lease monthly | Rent roll end | Lease end | Result | Lease source |",
            "| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |"]
    for r in res.suites:
        out.append(f"| {r.suite} | {r.tenant} | {r.sf:,.0f} | {usd(r.rr_monthly)} | {usd(r.lease_monthly)} | "
                   f"{r.rr_end or ''} | {r.lease_end or ''} | {r.status} | {r.lease_source} |")
    out += ["", "Evidence for each disagreement:", ""]
    for r in res.suites:
        if r.differences:
            out.append(f"- Suite {r.suite}: {' '.join(r.differences)}")
            out += [f"  - {label}: {cite(fid)}" for label, fid in r.evidence.items()]
    u, m = res.underwritten, res.as_marketed
    out += ["", "## Loan sizing at the asking price", "",
            "| | Seller NOI | Underwritten |", "| --- | ---: | ---: |",
            f"| NOI | {usd(m.noi)} | {usd(u.noi)} |", f"| Net cash flow after reserves | {usd(m.ncf)} | {usd(u.ncf)} |",
            f"| Loan by maximum loan to price | {usd(m.by_ltv)} | {usd(u.by_ltv)} |",
            f"| Loan by minimum DSCR | {usd(m.by_dscr)} | {usd(u.by_dscr)} |",
            f"| Loan by minimum debt yield | {usd(m.by_debt_yield)} | {usd(u.by_debt_yield)} |",
            f"| **Loan** | **{usd(m.loan)}** | **{usd(u.loan)}** |", f"| Binding test | {m.binding} | {u.binding} |",
            f"| Loan to price | {pct(m.ltv, 1)} | {pct(u.ltv, 1)} |", f"| DSCR | {m.dscr}x | {u.dscr}x |", "",
            "Term sheet sources:", ""]
    out += [f"- {label}: {cite(fid)}" for label, fid in res.term_evidence.items()]
    out += ["", "## Returns", "", "| | At the asking price | At the supportable price |", "| --- | ---: | ---: |"]
    x, y = res.returns_at_ask, res.returns_at_supportable
    for label, fmt in (("price", usd), ("loan", usd), ("equity", usd)):
        out.append(f"| {label.capitalize()} | {fmt(_cents(getattr(x, label)))} | {fmt(_cents(getattr(y, label)))} |")
    for label, attr in (("Going-in cap rate", "going_in_cap"), ("Year-1 cash on cash", "year1_cash_on_cash"),
                        ("Average cash on cash", "avg_cash_on_cash"), ("Unlevered IRR", "unlevered_irr"),
                        ("Levered IRR", "levered_irr")):
        out.append(f"| {label} | {pct(getattr(x, attr))} | {pct(getattr(y, attr))} |")
    out.append(f"| Equity multiple | {x.equity_multiple:.2f}x | {y.equity_multiple:.2f}x |")
    out += ["", f"Assumptions: rent growth {pct(a.rent_growth)}, expense growth {pct(a.expense_growth)}, "
            f"vacancy and credit loss {pct(a.vacancy_pct)}, management fee {pct(a.mgmt_fee_pct)} of effective "
            f"gross income, exit cap rate {pct(a.exit_cap)} on year-{a.hold_years + 1} NOI, sale costs "
            f"{pct(a.sale_cost_pct)}, closing costs {pct(a.closing_cost_pct)}, {a.hold_years}-year hold. "
            f"Year 1 starts {res.year1_start} (assumed closing). Year-1 expenses are the T-12 amounts with no "
            "step-up. Each suite pays its contract rent until its lease expires and is then assumed to renew at "
            "that rent grown from year 1, with no downtime or leasing cost.", "", "## Risks and flags", ""]
    out += [f"- {f}" for f in res.flags] or ["- None recorded."]
    overrides = [f"Suite {r.suite}: {o}" for r in res.suites for o in r.overrides]
    if overrides:
        out += ["", "## Analyst overrides (not source-validated)", ""] + [f"- {o}" for o in overrides]
    if reviewer_notes:
        out += ["", "## Analyst actions on record", ""] + [f"- {n}" for n in reviewer_notes]
    out += ["", "This brief frames a decision for committee. It is not an approval to buy or to lend."]
    return "\n".join(out)
