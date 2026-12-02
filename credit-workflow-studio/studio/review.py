"""Policy DEMO-PR-1: periodic review against the approved predecessor.

The prior review is a baseline to compare against. It is never current
evidence. Every draft figure is recomputed from the new period's documents.
Fictional teaching policy.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from decimal import Decimal

from pydantic import BaseModel, Field

from . import cashflow, liquidity
from .evidence import Fact, FactSet, Issue, divide, ratio, usd
from .ingest import Packet

POLICY_VERSION = "DEMO-PR-1"
POLICY_VERSIONS = {"periodic_review": POLICY_VERSION, "liquidity": liquidity.POLICY_VERSION,
                   "cash_flow": cashflow.POLICY_VERSION}
NOT_IN_PRIOR = "Not in prior review"


class DiffRow(BaseModel):
    key: str
    label: str
    unit: str
    prior: Decimal | None = None
    prior_text: str = NOT_IN_PRIOR
    draft: Decimal | None = None
    draft_text: str = ""
    change: Decimal | None = None
    change_text: str = ""
    status: str = ""
    reason: str = ""
    prior_fact_ids: list[str] = Field(default_factory=list)
    draft_fact_ids: list[str] = Field(default_factory=list)


class ReviewException(BaseModel):
    exc_id: str
    label: str
    detail: str
    fact_ids: list[str] = Field(default_factory=list)


class ReviewDraft(BaseModel):
    kind: str = "review"
    policy_versions: dict[str, str] = Field(default_factory=lambda: dict(POLICY_VERSIONS))
    loan_id: str                          # history key in the store; holds the borrower id
    borrower_id: str = ""
    loan_ref: str | None = None           # the loan named on the approved review
    period: str
    prior_period: str
    packet_name: str
    packet_hash: str
    rows: list[DiffRow] = Field(default_factory=list)
    exceptions: list[ReviewException] = Field(default_factory=list)
    blocking_errors: list[str] = Field(default_factory=list)
    narrative: list[str] = Field(default_factory=list)
    facts: dict[str, Fact] = Field(default_factory=dict)

    def row(self, key: str) -> DiffRow | None:
        return next((r for r in self.rows if r.key == key), None)


# ----------------------------------------------------------------- baseline

BASELINE_FIELDS = [
    ("noi", "Property NOI", "prior_noi"),
    ("debt_service", "Annual property debt service", "prior_debt_service"),
    ("dscr", "Property DSCR", "prior_dscr"),
    ("liquidity", "Documented guarantor liquidity", "prior_liquidity"),
    ("personal_coverage", "Guarantor personal coverage", "prior_personal_coverage"),
    ("property_description", "Property description", "property_description"),
]


def build_baseline(packet: Packet, facts: list[Fact]) -> dict | None:
    """Read the approved prior review into a plain record for immutable storage."""
    docs = packet.of_type("approved_review")
    if len(docs) != 1:
        return None
    doc = docs[0]
    fs = FactSet([f for f in facts if f.doc_digest == doc.digest])
    status, period = fs.one("review_status"), fs.one("review_period")
    if not period or not status or status.text != "Approved":
        return None
    fields = {}
    for key, label, name in BASELINE_FIELDS:
        f = fs.one(name)
        if f:
            fields[key] = {"label": label, "display": f.display(), "unit": f.unit,
                           "amount": str(f.amount) if f.amount is not None else None,
                           "fact_id": f.fact_id}
    by, on, borrower = fs.one("approved_by"), fs.one("approved_on"), fs.one("borrower_id")
    loan = fs.one("loan_ref")              # two Loan lines identify no loan; neither wins
    borrower_id = borrower.text if borrower else "UNKNOWN"
    return {
        "kind": "baseline",
        # "loan_id" is the store's history key and keeps its original value, the borrower id, so
        # stored sessions and the store schema are untouched. The loan itself is "loan_ref".
        "loan_id": borrower_id,
        "borrower_id": borrower_id,
        "loan_ref": loan.text if loan else None,
        "period": period.text,
        "approved_by": by.text if by else None,
        "approved_on": on.day.isoformat() if on else None,
        "source_filename": doc.filename,
        "source_digest": doc.digest,
        "fields": fields,
        "action_items": [{"text": f.text, "fact_id": f.fact_id} for f in fs.find("action_item")],
        "facts": {f.fact_id: f.model_dump(mode="json") for f in fs.facts},
    }


def baseline_markdown(b: dict) -> str:
    out = [f"# Approved credit review, {b['period']} (imported baseline)", "",
           "Synthetic teaching example. All parties and amounts are fictional.",
           f"Approved by {b['approved_by']} on {b['approved_on']}. "
           f"Source: {b['source_filename']} ({b['source_digest'][:12]}).", "",
           "| Measure | Approved value |", "| --- | ---: |"]
    out += [f"| {v['label']} | {v['display']} |" for v in b["fields"].values()]
    out.insert(4, f"Borrower {b.get('borrower_id', b['loan_id'])}. Loan {b.get('loan_ref') or 'not identified'}.")
    out += ["", "## Action items", ""] + [f"- {a['text']}" for a in b["action_items"]]
    return "\n".join(out)


# -------------------------------------------------------------------- draft

def _months(start: date, end: date) -> list[str]:
    """Calendar months from start to end, or none unless the range is whole months:
    it must begin on the first of a month and end on the last day of one. Touching
    twelve months (Jan 31 to Dec 1) is not a twelve-month period."""
    if start.day != 1 or (end + timedelta(days=1)).day != 1:
        return []
    out, y, m = [], start.year, start.month
    while (y, m) <= (end.year, end.month):
        out.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def _prior(b: dict, key: str) -> tuple[Decimal | None, str, list[str]]:
    v = b["fields"].get(key)
    if not v:
        return None, NOT_IN_PRIOR, []
    amt = Decimal(v["amount"]) if v["amount"] is not None else None
    return amt, v["display"], [v["fact_id"]]


def build_draft(packet: Packet, facts: list[Fact], evidence_issues: list[Issue], baseline: dict) -> ReviewDraft:
    fs = FactSet(facts)
    bfacts = {k: Fact.model_validate(v) for k, v in baseline["facts"].items()}
    blocking: list[str] = [i.message for i in packet.issues + evidence_issues if i.blocking]
    blocking += [f"Evidence validation failed at {f.locator()} ({f.field}): {f.validation_note}"
                 for f in fs.failed()]
    source_blocked = bool(blocking)

    ops = fs.find("operating_line")
    pays = fs.find("debt_payment")
    op_periods = {f.period for f in ops}
    op_obligors = {f.subject for f in ops}
    end_year = None
    t12_months: list[str] = []
    if len(op_periods) == 1:
        try:
            s, e = next(iter(op_periods)).split("..")
            months = _months(date.fromisoformat(s), date.fromisoformat(e))
        except ValueError:
            months = []
        if len(months) == 12:
            t12_months, end_year = months, e[:4]
        else:
            blocking.append("The operating statement does not cover 12 complete months (first day of a month "
                            "through the last day of the twelfth). Request a trailing-12-month statement.")
    period = f"FY{end_year}" if end_year else "UNKNOWN"
    borrower = baseline.get("borrower_id", baseline["loan_id"])
    loan = baseline.get("loan_ref")
    d = ReviewDraft(loan_id=baseline["loan_id"], borrower_id=borrower, loan_ref=loan, period=period, prior_period=baseline["period"],
                    packet_name=packet.name, packet_hash=packet.packet_hash)
    prior_year = re.fullmatch(r"FY(\d{4})", baseline["period"] or "")
    if end_year and prior_year and int(end_year) <= int(prior_year.group(1)):
        blocking.append(f"New evidence is for {period}, which is not later than the approved "
                        f"{baseline['period']} review. A periodic review needs a later reporting period.")

    # --- borrower binding: current documents must belong to the borrower of the approved review.
    # Agreeing with each other is not enough.
    term_borrowers = {f.text for f in fs.find("borrower_id", "facility_terms")}
    if borrower == "UNKNOWN":
        blocking.append("The approved review does not identify its borrower, so current documents cannot be "
                        "tied to it.")
    # Terms that name no borrower are not this borrower's terms either: silence does not pass.
    has_terms = bool(packet.of_type("facility_terms"))
    wrong_terms = has_terms and term_borrowers != {borrower}
    if wrong_terms:
        blocking.append(
            (f"The facility terms name borrower {', '.join(sorted(term_borrowers))}; the approved review is for "
             f"{borrower}." if term_borrowers else
             f"The facility terms do not identify one borrower; the approved review is for {borrower}.")
            + " Request the terms for this facility.")
    base_guarantors = {f.text for f in bfacts.values() if f.field == "guarantor_id"}
    term_guarantors = {f.text for f in fs.find("guarantor_id", "facility_terms")}
    wrong_terms_guarantor = has_terms and len(base_guarantors) == 1 and term_guarantors != base_guarantors
    if wrong_terms_guarantor:
        blocking.append(
            f"The facility terms name guarantor {', '.join(sorted(term_guarantors)) or '(none)'}; the approved "
            f"review is for guarantor {', '.join(sorted(base_guarantors))}. Request the terms for this facility.")
    wrong_ops = bool(ops) and op_obligors != {borrower}
    pay_obligors = {f.subject for f in pays}
    wrong_pays = bool(pays) and pay_obligors != {borrower}

    # --- loan binding: the right borrower is not enough. The schedule must carry exactly one loan id
    # and it must be the loan on the approved review; the facility terms must not name another loan.
    def ids(values) -> str:
        return ", ".join(sorted(v or "(blank)" for v in values))

    pay_loans = {f.text or "" for f in pays}
    term_loans = {f.text for f in fs.find("loan_ref", "facility_terms")}
    if not loan:
        blocking.append("The approved review does not identify its loan (it needs exactly one Loan line), so "
                        "the debt schedule and facility terms cannot be tied to it. Debt service and DSCR are "
                        "blocked.")
    wrong_loan = bool(pays) and pay_loans != {loan}
    wrong_terms_loan = bool(loan) and has_terms and term_loans != {loan}
    if wrong_terms_loan:
        blocking.append(
            (f"The facility terms name loan {ids(term_loans)}; the approved review is for loan {loan}."
             if term_loans else
             f"The facility terms do not identify one loan; the approved review is for loan {loan}.")
            + " Request the terms for this loan.")

    # --- NOI
    p_amt, p_txt, p_ids = _prior(baseline, "noi")
    noi = None
    row = DiffRow(key="noi", label="Property NOI", unit="USD", prior=p_amt, prior_text=p_txt, prior_fact_ids=p_ids)
    bad_cat = [f for f in ops if f.attrs.get("category") not in ("income", "expense")]
    if not ops:
        blocking.append("Operating statement missing. NOI cannot be computed. Request the T-12 statement.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    elif wrong_ops:
        blocking.append(f"The operating statement is for {', '.join(sorted(op_obligors))}; this review is for "
                        f"borrower {borrower}. NOI is blocked. Request this borrower's statement.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    elif len(op_periods) != 1 or len(op_obligors) != 1 or bad_cat or any(f.amount < 0 for f in ops):
        blocking.append("Operating statement mixes periods or obligors, or has unknown categories or "
                        "negative lines. NOI is blocked.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    else:
        inc = sum((f.amount for f in ops if f.attrs["category"] == "income"), Decimal(0))
        exp = sum((f.amount for f in ops if f.attrs["category"] == "expense"), Decimal(0))
        noi = inc - exp
        row.draft, row.draft_fact_ids = noi, [f.fact_id for f in ops]
        row.draft_text = f"{usd(inc)} income - {usd(exp)} expenses = {usd(noi)}"
        _set_change(row, usd)
        row.reason = (f"Recomputed from the {period} T-12 operating statement. "
                      "The evidence does not state a cause for the change.")
    d.rows.append(row)

    # --- debt service
    p_amt, p_txt, p_ids = _prior(baseline, "debt_service")
    ds = None
    row = DiffRow(key="debt_service", label="Annual property debt service", unit="USD",
                  prior=p_amt, prior_text=p_txt, prior_fact_ids=p_ids)
    pay_months = sorted(f.period for f in pays)
    if wrong_pays:
        blocking.append(f"The debt schedule is for {', '.join(sorted(pay_obligors))}; this review is for "
                        f"borrower {borrower}. Debt service is blocked. Request this borrower's schedule.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    elif wrong_loan:
        if loan and len(pay_loans) > 1:
            blocking.append(f"The debt schedule mixes more than one loan ({ids(pay_loans)}); the approved "
                            f"review is for loan {loan}. Debt service and DSCR are blocked. Request a "
                            "schedule for this loan only.")
        elif loan:
            blocking.append(f"The debt schedule is for loan {ids(pay_loans)}; the approved review is for "
                            f"loan {loan}. Debt service and DSCR are blocked. Request this loan's schedule.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
        row.reason = "The debt schedule is not tied to the loan on the approved review."
    elif any(f.amount < 0 for f in pays):
        blocking.append("The debt schedule has a negative payment. Debt service is blocked.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    elif not pays:
        blocking.append("Property debt schedule missing. Debt service and DSCR cannot be computed. "
                        "Request the debt schedule for the T-12 period.")
        row.status, row.draft_text = "BLOCKED", "Not computed"
    else:
        ds = sum((f.amount for f in pays), Decimal(0))
        row.draft, row.draft_text, row.draft_fact_ids = ds, usd(ds), [f.fact_id for f in pays]
        _set_change(row, usd)
        if row.change == 0:
            row.status = "UNCHANGED AMOUNT, RE-EVIDENCED"
        row.reason = (f"Summed from {len(pays)} payments on the current debt schedule "
                      f"({pay_months[0]} to {pay_months[-1]}). Not carried forward from the prior review.")
    d.rows.append(row)

    # --- DSCR: same 12 months and same obligor, or no ratio
    p_amt, p_txt, p_ids = _prior(baseline, "dscr")
    row = DiffRow(key="dscr", label="Property DSCR", unit="ratio", prior=p_amt, prior_text=p_txt, prior_fact_ids=p_ids)
    min_dscr = fs.one("min_dscr", "facility_terms")
    dscr = None
    if noi is None or ds is None:
        row.status, row.draft_text = "BLOCKED", "Blocked: an input is missing"
    elif wrong_terms:
        row.status, row.draft_text = "BLOCKED", "Blocked: facility terms are not this borrower's"
        row.reason = "The covenant minimum comes from the facility terms, which do not name this borrower."
    elif wrong_terms_loan:
        row.status, row.draft_text = "BLOCKED", "Blocked: facility terms are for another loan"
        row.reason = "The covenant minimum comes from the facility terms, which name a different loan."
    elif wrong_terms_guarantor:
        row.status, row.draft_text = "BLOCKED", "Blocked: facility terms are for another guarantor"
        row.reason = "The covenant minimum comes from the facility terms, which name a different guarantor."
    elif not t12_months:
        row.status, row.draft_text = "BLOCKED", "Blocked: no valid 12-month period"
        row.reason = "The operating statement period is not a valid 12 months, so no annual ratio is stated."
    elif pay_months != t12_months or pay_obligors != op_obligors:
        msg = (f"Period or obligor mismatch: the T-12 covers {t12_months[0]} to {t12_months[-1]} for "
               f"{', '.join(sorted(op_obligors))}; the debt schedule covers {pay_months[0]} to {pay_months[-1]} "
               f"({len(pay_months)} payments) for {', '.join(sorted(pay_obligors))}. "
               "DSCR is blocked. Request a debt schedule matching the T-12 period.")
        blocking.append(msg)
        row.status, row.draft_text, row.reason = "BLOCKED", "Blocked: periods differ", msg
    elif ds == 0:
        blocking.append("Property debt service is zero. DSCR is undefined.")
        row.status, row.draft_text = "BLOCKED", "N/A"
    else:
        exact = noi / ds                     # the covenant is tested on this, never on the displayed value
        dscr = divide(noi, ds)
        row.draft, row.draft_text = dscr, f"{usd(noi)} / {usd(ds)} = {ratio(dscr)}"
        row.draft_fact_ids = d.row("noi").draft_fact_ids + d.row("debt_service").draft_fact_ids
        _set_change(row, ratio)
        row.reason = f"NOI and debt service cover the same 12 months ({t12_months[0]} to {t12_months[-1]}) and obligor."
        if min_dscr is None:
            blocking.append("Minimum property DSCR was not found in the facility terms. The covenant test cannot run.")
        elif exact < min_dscr.amount:
            row.draft_fact_ids.append(min_dscr.fact_id)
            row.status = "CHANGED; EXCEPTION"
            d.exceptions.append(ReviewException(
                exc_id="dscr_below_minimum", label="Property DSCR below minimum",
                detail=f"Property DSCR {ratio(dscr)} is below the {ratio(min_dscr.amount)} fictional minimum."
                       + ("" if exact == dscr else f" Tested on the unrounded ratio, {exact:.4f}; "
                                                   f"{ratio(dscr)} is that figure rounded down."),
                fact_ids=row.draft_fact_ids))
    d.rows.append(row)

    # --- guarantor liquidity, rerun on the current packet
    liq = liquidity.run_liquidity(packet, facts)
    p_amt, p_txt, p_ids = _prior(baseline, "liquidity")
    row = DiffRow(key="liquidity", label="Documented guarantor liquidity", unit="USD",
                  prior=p_amt, prior_text=p_txt, prior_fact_ids=p_ids,
                  draft_fact_ids=liq.supporting_fact_ids)
    if liq.documented_total is None:
        row.status, row.draft_text = "INCOMPLETE", "Not determined"
    else:
        row.draft = liq.documented_total
        row.draft_text = f"{usd(liq.documented_total)} documented; {usd(liq.unresolved_total)} unresolved"
        _set_change(row, usd)
        row.reason = ("Documented amount under DEMO-LIQ-1 from the current statements. A lower documented "
                      "amount reflects current evidence. It is not proof of asset depletion.")
        if liq.shortfall:
            row.status = "CHANGED; EXCEPTION"
            row.change_text += f" (documented). Current verification shortfall {usd(liq.shortfall)}"
            d.exceptions.append(ReviewException(
                exc_id="liquidity_verification_shortfall", label="Guarantor liquidity verification shortfall",
                detail=(f"Documented accessible liquidity {usd(liq.documented_total)} is {usd(liq.shortfall)} "
                        f"short of the {usd(liq.threshold)} threshold. {usd(liq.unresolved_total)} is unresolved."),
                fact_ids=liq.supporting_fact_ids))
    d.rows.append(row)

    # --- guarantor personal coverage: separate measure, separate row
    reviewed = {f.text for f in bfacts.values() if f.field == "guarantor_id"}
    # personal coverage is the reviewed guarantor's. Another person's documents do not stand in for it.
    cf = cashflow.run_cash_flow(facts, subject=next(iter(reviewed)) if len(reviewed) == 1 else "G-01",
                                period=end_year or "")
    p_amt, p_txt, p_ids = _prior(baseline, "personal_coverage")
    row = DiffRow(key="personal_coverage", label="Guarantor personal coverage", unit="ratio",
                  prior=p_amt, prior_text=p_txt, prior_fact_ids=p_ids,
                  draft_fact_ids=cf.supporting_fact_ids)
    if cf.coverage is None:
        row.status, row.draft_text = "INCOMPLETE", f"Not asserted ({cf.status})"
        row.reason = " ".join(cf.holds)
        d.exceptions.append(ReviewException(
            exc_id="personal_coverage_incomplete", label="Guarantor personal coverage not determined",
            detail=f"Cash-flow workflow status {cf.status}. {' '.join(cf.holds)}", fact_ids=cf.supporting_fact_ids))
    else:
        row.draft = cf.coverage
        row.draft_text = f"{usd(cf.available)} / {usd(cf.debt_service)} = {ratio(cf.coverage)}"
        if p_amt is None:
            row.status, row.change_text = "NEWLY TESTED", "No prior value; no year-over-year change"
            row.reason = ("Not tested in the prior review. A missing prior field is not a zero baseline. "
                          "Personal obligor only; property debt service is excluded.")
        else:
            _set_change(row, ratio)
    d.rows.append(row)

    # --- descriptive carry-forwards and action items
    desc = baseline["fields"].get("property_description")
    if desc:
        d.rows.append(DiffRow(
            key="property_description", label="Property description", unit="text",
            prior_text=desc["display"], draft_text=desc["display"], change_text="None",
            status="CARRIED FORWARD, NOT RE-EVIDENCED", prior_fact_ids=[desc["fact_id"]],
            reason="Descriptive field preserved from the prior review. The current packet does not re-evidence it."))
    for i, a in enumerate(baseline["action_items"], 1):
        d.rows.append(DiffRow(
            key=f"action_item_{i}", label=f"Prior action item {i}", unit="text",
            prior_text=a["text"], draft_text=a["text"], change_text="None",
            status="CARRIED FORWARD, REQUIRES RECONFIRMATION", prior_fact_ids=[a["fact_id"]],
            reason="Open item from the prior review. The current packet does not show it was completed."))

    d.blocking_errors = list(dict.fromkeys(blocking))
    if source_blocked:
        # Integrity or evidence validation failed: nothing computed from this packet is asserted.
        for key in ("noi", "debt_service", "dscr", "liquidity", "personal_coverage"):
            r = d.row(key)
            r.draft, r.change, r.status = None, None, "BLOCKED"
            r.draft_text, r.change_text = "Blocked: source validation failed", "Not stated"
            r.reason = "A document failed integrity or evidence validation. No figure is asserted."
        d.exceptions = []
        d.narrative = ["Source validation failed for this packet. No current-period figures are stated "
                       "and the review cannot be approved."]
    else:
        d.narrative = _narrative(d, liq, min_dscr)
    cited = {i for r in d.rows for i in r.prior_fact_ids + r.draft_fact_ids}
    all_facts = {**bfacts, **fs.by_id}
    d.facts = {i: all_facts[i] for i in cited if i in all_facts}
    return d


def _set_change(row: DiffRow, fmt) -> None:
    if row.prior is None:
        row.status, row.change_text = "NEWLY TESTED", "No prior value; no year-over-year change"
        return
    row.change = row.draft - row.prior
    sign = "+" if row.change > 0 else ""
    row.change_text = "No change in amount" if row.change == 0 else f"{sign}{fmt(row.change)}"
    row.status = "UNCHANGED" if row.change == 0 else "CHANGED"


def _narrative(d: ReviewDraft, liq, min_dscr) -> list[str]:
    """Sentences built only from the rows above, so prose and table cannot disagree."""
    out = []
    r = d.row("noi")
    if r.draft is not None and r.change is not None:
        direction = "lower than" if r.change < 0 else "higher than" if r.change > 0 else "equal to"
        delta = f"{usd(abs(r.change))} " if r.change else ""
        out.append(f"Property NOI for {d.period} is {usd(r.draft)} ({r.draft_text}), {delta}{direction} the "
                   f"{usd(r.prior)} in the approved {d.prior_period} review. "
                   "The documents reviewed do not state a cause for the change.")
    r = d.row("debt_service")
    if r.draft is not None and r.change is not None:
        same = "unchanged from the prior review" if r.change == 0 else f"changed by {usd(r.change)} from {usd(r.prior)}"
        out.append(f"Annual property debt service is {usd(r.draft)}, {same}, and is supported by the "
                   f"{d.period} debt schedule rather than carried forward.")
    r = d.row("dscr")
    if r.draft is not None:
        s = f"Property DSCR is {ratio(r.draft)}"
        if r.change is not None:
            s += f", a change of {ratio(r.change)} from {ratio(r.prior)}"
        if min_dscr and any(e.exc_id == "dscr_below_minimum" for e in d.exceptions):
            s += f", and is below the {ratio(min_dscr.amount)} fictional minimum. This exception is open"
        out.append(s + ".")
    elif r.status == "BLOCKED":
        out.append("Property DSCR is blocked and no ratio is stated. " + r.reason)
    r = d.row("liquidity")
    if r.draft is not None:
        s = f"Documented guarantor liquidity is {usd(liq.documented_total)}; {usd(liq.unresolved_total)} of reported balances is unresolved"
        if liq.shortfall:
            s += f", leaving a {usd(liq.shortfall)} verification shortfall against the {usd(liq.threshold)} threshold"
        out.append(s + ". The documented figure reflects current evidence and is not proof that assets were depleted.")
    r = d.row("personal_coverage")
    if r.draft is not None:
        tail = ("It was not tested in the prior review, so no year-over-year change is stated."
                if r.prior is None else f"The prior review showed {ratio(r.prior)}.")
        out.append(f"Guarantor personal coverage is {ratio(r.draft)}. {tail} "
                   "It is a separate measure from property DSCR.")
    else:
        out.append("Guarantor personal coverage is not asserted for this period.")
    return out


# ---------------------------------------------------------------- rendering

def review_markdown(content: dict, actions: list[dict], meta: dict) -> str:
    """Versioned Markdown review rendered from stored content only."""
    facts = content.get("facts", {})

    def cites(ids: list[str]) -> str:
        seen = []
        for i in ids:
            f = facts.get(i)
            if f:
                where = f"p.{f['page']}" if f.get("page") else f"row {f['row']}"
                seen.append(f"{f['filename']} {where}")
        return "; ".join(dict.fromkeys(seen)) or "none"

    approved = meta.get("status") == "approved"
    out = [
        f"# Periodic credit review, {content['period']} ({meta.get('label', 'draft')})", "",
        "Synthetic teaching example. All parties and amounts are fictional.", "",
        f"- Status: {'APPROVED REVIEW DOCUMENTING OPEN EXCEPTIONS' if approved and content['exceptions'] else meta.get('status', 'draft').upper()}",
        f"- Version: {meta.get('version_id')} | Parent: {meta.get('parent_version')}",
        f"- Borrower: {content.get('borrower_id') or content.get('loan_id')} | "
        f"Loan: {content.get('loan_ref') or 'not identified'}",
        f"- Packet: {content['packet_name']} | hash {content['packet_hash']}",
        f"- Policy versions: {', '.join(f'{k}={v}' for k, v in sorted(content['policy_versions'].items()))}",
    ]
    if approved:
        out.append(f"- Approved by {meta['reviewer_alias']} at {meta['approved_at']}. Reason: {meta['reason']}")
        out.append("- Approval records the review. It does not clear the credit exceptions and does not authorize credit.")
    out += ["", "## Comparison with the approved prior review", "",
            "| Measure | Prior approved | Draft | Change | Status | Prior source | Draft source |",
            "| --- | --- | --- | --- | --- | --- | --- |"]
    for r in content["rows"]:
        out.append(f"| {r['label']} | {r['prior_text']} | {r['draft_text']} | {r['change_text']} | {r['status']} | "
                   f"{cites(r['prior_fact_ids'])} | {cites(r['draft_fact_ids'])} |")
    out += ["", "## Change reasons", ""] + [f"- {r['label']}: {r['reason']}" for r in content["rows"] if r["reason"]]
    out += ["", "## Narrative", ""] + content["narrative"]
    if content["blocking_errors"]:
        out += ["", "## Blocking source-validation errors", ""] + [f"- {e}" for e in content["blocking_errors"]]
    out += ["", "## Material exceptions", ""]
    by_exc = {a["exc_id"]: a for a in actions}
    for e in content["exceptions"]:
        a = by_exc.get(e["exc_id"])
        out.append(f"- **{e['label']}** (OPEN). {e['detail']}")
        if a:
            out.append(f"  - Acknowledged by {a['analyst']} at {a['created_at']}. Follow-up: {a['follow_up']}")
        else:
            out.append("  - No acknowledgment recorded.")
    if not content["exceptions"]:
        out.append("- None.")
    return "\n".join(out)


def diff_json(content: dict, actions: list[dict], meta: dict) -> dict:
    """Machine-readable diff with citations."""
    facts = content.get("facts", {})

    def cite(ids):
        return [{k: facts[i].get(k) for k in ("fact_id", "filename", "page", "row", "snippet", "doc_digest", "validation")}
                for i in ids if i in facts]

    return {
        "version": meta.get("version_id"), "parent_version": meta.get("parent_version"),
        "status": meta.get("status"), "reviewer_alias": meta.get("reviewer_alias"),
        "approved_at": meta.get("approved_at"), "reason": meta.get("reason"),
        "borrower_id": content.get("borrower_id") or content.get("loan_id"), "loan_ref": content.get("loan_ref"),
        "period": content["period"], "prior_period": content["prior_period"],
        "packet_hash": content["packet_hash"], "policy_versions": content["policy_versions"],
        "blocking_errors": content["blocking_errors"],
        "rows": [{
            "key": r["key"], "label": r["label"], "unit": r["unit"], "prior": r["prior"], "draft": r["draft"],
            "absolute_change": r["change"], "prior_text": r["prior_text"], "draft_text": r["draft_text"],
            "status": r["status"], "change_reason": r["reason"],
            "prior_citations": cite(r["prior_fact_ids"]), "draft_citations": cite(r["draft_fact_ids"]),
        } for r in content["rows"]],
        "exceptions": [{**{k: e[k] for k in ("exc_id", "label", "detail")}, "state": "open",
                        "acknowledgment": next((a for a in actions if a["exc_id"] == e["exc_id"]), None)}
                       for e in content["exceptions"]],
    }


def narrative_figures(text: str) -> set[str]:
    return set(re.findall(r"-?\$\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+\.\d{2}x", text))
