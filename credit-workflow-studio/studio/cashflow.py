"""Policy DEMO-CF-2: documented guarantor cash available for personal debt service.

Fictional teaching policy, not a lender standard and not a tax parser.
Receipts are matched by entity, period and event reference. Two amounts
are never merged just because they are equal.

A matched receipt proves the cash arrived, not that it will arrive again.
DEMO-CF-2 adds a recurrence test: a received distribution counts only when
the partnership extract states a character the policy knows as recurring,
and only up to the prior-year operating distribution amount.
"""
from __future__ import annotations

import csv
import io
from decimal import Decimal

from pydantic import BaseModel, Field

from .evidence import Fact, FactSet, divide, ratio, usd

POLICY_VERSION = "DEMO-CF-2"

# Treatment comes from the explicit character line only. Any other wording, or no
# line, goes to an analyst. The policy does not guess from near-miss language.
CHARACTER_RULES = {
    "Operating distribution": "recurring",
    "Return of capital": "nonrecurring",
    "Sale or refinancing proceeds": "nonrecurring",
}
RECURRENCE_RULE = ("Recurrence test: character must read 'Operating distribution'; included amount is capped "
                   "at the prior-year operating distributions.")


class Override(BaseModel):
    """An approved override, kept beside the observed value and never merged into it."""
    line_key: str
    amount: Decimal
    reason: str
    reviewer_id: str


class BridgeLine(BaseModel):
    key: str
    label: str
    observed: Decimal | None
    included: Decimal | None = None       # signed effect on the numerator; None = not in the bridge
    treatment: str
    status: str = "OK"                    # OK | PENDING | CONFLICT | MISSING | EXCLUDED
    note: str = ""
    fact_ids: list[str] = Field(default_factory=list)
    recurrence_fact_ids: list[str] = Field(default_factory=list)   # character line and prior-year history
    override: Override | None = None


class CashFlowResult(BaseModel):
    policy_version: str = POLICY_VERSION
    subject: str
    period: str
    lines: list[BridgeLine] = Field(default_factory=list)
    gross_inflow: Decimal | None = None
    available: Decimal | None = None
    debt_service: Decimal | None = None
    coverage: Decimal | None = None
    surplus: Decimal | None = None
    provisional_subtotal: Decimal | None = None
    status: str = "INCOMPLETE"            # COMPLETE | HOLD | INCOMPLETE | COVERAGE UNDEFINED
    holds: list[str] = Field(default_factory=list)
    disclosures: list[str] = Field(default_factory=list)   # received amounts the recurrence test leaves out
    next_actions: list[str] = Field(default_factory=list)
    supporting_fact_ids: list[str] = Field(default_factory=list)
    overrides: list[Override] = Field(default_factory=list)

    def line(self, key: str) -> BridgeLine | None:
        return next((ln for ln in self.lines if ln.key == key), None)


def run_cash_flow(facts: list[Fact], subject: str = "G-01", period: str = "2025",
                  overrides: list[Override] | None = None,
                  policy_version: str = POLICY_VERSION,
                  blocking: list[str] | None = None) -> CashFlowResult:
    if policy_version != POLICY_VERSION:
        raise ValueError(f"Policy {policy_version} is not implemented. An alternate policy needs its own "
                         "version and an explicit recalculation.")
    for ov in overrides or []:
        if ov.amount < 0 or not ov.reason.strip() or not ov.reviewer_id.strip():
            raise ValueError("An override needs a non-negative amount, a reason and a reviewer ID.")
    fs = FactSet(facts)
    res = CashFlowResult(subject=subject, period=period, overrides=overrides or [])
    holds, lines = res.holds, res.lines

    def doc_count(doc_type: str) -> int:
        return len({f.doc_digest for f in facts if f.doc_type == doc_type})

    # --- individual return: scope to the right taxpayer and year
    tax_ok = False
    tp, ty = fs.one("taxpayer_id", "tax_return"), fs.one("tax_year", "tax_return")
    if doc_count("tax_return") > 1:
        holds.append("More than one individual tax return extract is in the packet. "
                     "The policy will not choose between them.")
    elif tp is None:
        holds.append("No individual tax return extract in the packet.")
    elif tp.text != subject:
        holds.append(f"Wrong taxpayer: the return is for {tp.text}, not {subject}. It is not used.")
    elif ty is None or ty.text != period:
        holds.append(f"The return is for tax year {ty.text if ty else 'unknown'}, not {period}.")
    else:
        tax_ok = True

    def tax_amount(field: str) -> Fact | None:
        return fs.one(field, "tax_return") if tax_ok else None

    wages = tax_amount("wages")
    lines.append(BridgeLine(
        key="wages", label="Wages", observed=wages.amount if wages else None,
        included=wages.amount if wages else None, treatment="Include once",
        status="OK" if wages else "MISSING", fact_ids=[wages.fact_id] if wages else [],
        note="" if wages else "Wages not supported for this taxpayer and year."))
    if not wages:
        holds.append("Wages are missing.")

    # --- partnership extract
    k1_ok = False
    partner, k1y = fs.one("partner_id", "partnership_extract"), fs.one("tax_year", "partnership_extract")
    entity = fs.one("partnership_id", "partnership_extract")
    if doc_count("partnership_extract") > 1:
        holds.append("More than one partnership extract is in the packet. This demo policy supports one; "
                     "distributions are not included.")
    elif partner and partner.text == subject and k1y and k1y.text == period and entity:
        k1_ok = True
    elif partner:
        holds.append(f"The partnership extract is for partner {partner.text}, year "
                     f"{k1y.text if k1y else 'unknown'}. It does not match {subject} / {period}.")

    alloc = fs.one("ordinary_income", "partnership_extract") if k1_ok else None
    passthru = tax_amount("passthrough_income")
    if alloc or passthru:
        note = "Taxable allocation. Appears on the partnership extract and the individual return; neither is a cash receipt."
        if alloc and passthru and alloc.amount != passthru.amount:
            note += f" The two documents disagree ({usd(alloc.amount)} vs {usd(passthru.amount)}): analyst review."
        lines.append(BridgeLine(
            key="passthrough", label="Ordinary partnership income (taxable allocation)",
            observed=(alloc or passthru).amount, included=None, treatment="Disclose only; not cash",
            status="EXCLUDED", note=note, fact_ids=[f.fact_id for f in (alloc, passthru) if f]))

    # --- distributions: match the extract to actual receipts
    dists = fs.find("distribution", "partnership_extract") if k1_ok else []
    receipts = [f for f in fs.find("cash_receipt") if f.subject == subject and f.period == period]
    other_owner = [f for f in fs.find("cash_receipt") if f.subject != subject]
    used_receipts: set[str] = set()
    ref_count: dict[str, int] = {}
    for d in dists:
        ref_count[d.attrs["event_ref"]] = ref_count.get(d.attrs["event_ref"], 0) + 1

    # recurrence evidence. A line stated more than once is not interpreted, so neither the first
    # nor the last (possibly hidden) line can win.
    characters: dict[str, list[Fact]] = {}
    for f in (fs.find("distribution_character", "partnership_extract") if k1_ok else []):
        characters.setdefault(f.attrs.get("event_ref", ""), []).append(f)
    history = fs.find("prior_year_distributions", "partnership_extract") if k1_ok else []
    prior_year = history[0] if len(history) == 1 and history[0].amount >= 0 else None
    cap_left = prior_year.amount if prior_year else None
    history_hold = ""

    def recurrence(line: BridgeLine, d: Fact, ref: str) -> list[BridgeLine]:
        """Decide whether a matched, received distribution enters the bridge.
        Returns any extra disclosed line to place after it."""
        nonlocal cap_left, history_hold
        chars = characters.get(ref, [])
        line.recurrence_fact_ids = list(dict.fromkeys(c.fact_id for c in chars))
        if len(chars) > 1:
            line.status, line.treatment = "CONFLICT", "Pending: character stated more than once"
            line.note = ("The partnership extract states more than one character for this distribution. "
                         "Contradictory content is not interpreted.")
            holds.append(f"{ref}: more than one character line on the partnership extract. Analyst review.")
            return []
        if not chars:
            line.status, line.treatment = "PENDING", "Pending: analyst review of character"
            line.note = ("Received, but the partnership extract does not state the character of this "
                         "distribution, so recurrence is not shown.")
            holds.append(f"{ref}: no character line for this distribution. Analyst review; request the "
                         "partnership's statement of what the distribution was.")
            return []
        wording = chars[0].text or ""
        rule = CHARACTER_RULES.get(wording)
        if rule is None:
            line.status, line.treatment = "PENDING", "Pending: analyst review of character"
            line.note = (f"Received, but the stated character '{wording}' is not wording {POLICY_VERSION} "
                         "knows. The policy does not interpret unfamiliar language.")
            holds.append(f"{ref}: distribution character '{wording}' is not wording the policy knows. "
                         "Analyst review.")
            return []
        if rule == "nonrecurring":
            line.status, line.treatment = "EXCLUDED", "Excluded: nonrecurring character"
            line.note = (f"Received and matched to a cash receipt, but its stated character is '{wording}', "
                         f"which {POLICY_VERSION} treats as nonrecurring. Disclosed; not in the bridge.")
            res.disclosures.append(f"{ref}: {usd(d.amount)} received as '{wording}' is excluded as nonrecurring.")
            return []
        if prior_year is None:
            line.recurrence_fact_ids += list(dict.fromkeys(h.fact_id for h in history))
            line.status, line.treatment = "PENDING", "Pending: prior-year history not usable"
            if len(history) > 1:
                history_hold = ("The partnership extract states more than one prior-year operating "
                                "distributions line. Contradictory content is not interpreted. Request the "
                                "prior-year partnership extract.")
            else:
                history_hold = ("Prior-year operating distributions are missing, unreadable or negative, so "
                                "recurrence cannot be tested. Request the prior-year partnership extract.")
            line.note = ("Operating distribution received, but there is no usable prior-year amount to "
                         "test it against.")
            return []
        line.recurrence_fact_ids.append(prior_year.fact_id)
        allowed = min(d.amount, cap_left)
        cap_left -= allowed
        line.included = allowed
        line.note = (f"Matched on entity {entity.text}, period {period} and reference {ref}. "
                     f"The amount appears in {len(line.fact_ids)} records and enters the bridge once. "
                     f"Recurrence test: character '{wording}'; prior-year operating distributions "
                     f"{usd(prior_year.amount)}.")
        if allowed == d.amount:
            return []
        excess = d.amount - allowed
        line.treatment = "Include up to prior-year level"
        line.note += f" {usd(allowed)} included; {usd(excess)} is above the prior-year level."
        res.disclosures.append(f"{ref}: {usd(excess)} above the prior-year operating distributions of "
                               f"{usd(prior_year.amount)} is not yet recurring and is excluded.")
        return [BridgeLine(
            key=f"distribution:{ref}:excess", label=f"Cash distribution, {ref}: above prior-year level",
            observed=excess, treatment="Excluded: not yet recurring", status="EXCLUDED",
            note=(f"Operating distributions this year exceed the prior-year {usd(prior_year.amount)}. "
                  f"The {usd(excess)} excess is not yet recurring and is left out of the bridge."),
            fact_ids=[d.fact_id], recurrence_fact_ids=list(line.recurrence_fact_ids))]

    for n, d in enumerate(dists):
        ref = d.attrs["event_ref"]
        if ref_count[ref] > 1:
            lines.append(BridgeLine(
                key=f"distribution:{ref}:{n}", label=f"Cash distribution, {ref}", observed=d.amount,
                treatment="Pending: reference listed more than once", status="CONFLICT", fact_ids=[d.fact_id],
                note="The partnership extract lists this event reference more than once. One receipt cannot "
                     "support two distributions."))
            used_receipts.update(r.fact_id for r in receipts if r.text == ref)
            holds.append(f"{ref}: listed more than once on the partnership extract.")
            continue
        hits = [r for r in receipts if r.text == ref and r.attrs.get("counterparty_id") == entity.text]
        # identical records (same entity, reference, date and amount) are one event recorded twice
        distinct = {(r.day, r.amount) for r in hits}
        ids = [d.fact_id] + [r.fact_id for r in hits]
        used_receipts.update(r.fact_id for r in hits)
        line = BridgeLine(key=f"distribution:{ref}", label=f"Cash distribution, {ref}",
                          observed=d.amount, treatment="Include once", fact_ids=ids)
        if not hits:
            line.status, line.treatment = "PENDING", "Pending: receipt not in packet"
            line.note = "The partnership extract reports this distribution but no matching cash receipt was found."
            holds.append(f"{ref}: cash receipt missing. Final coverage is suppressed under {POLICY_VERSION}.")
        elif len(distinct) > 1 or next(iter(distinct))[1] != d.amount:
            line.status, line.treatment = "CONFLICT", "Pending: amounts conflict"
            amts = ", ".join(usd(a) for _, a in sorted(distinct, key=lambda x: str(x)))
            line.note = f"Extract shows {usd(d.amount)}; cash activity shows {amts} for the same reference."
            holds.append(f"{ref}: receipt conflicts with the partnership extract.")
        else:
            extra = recurrence(line, d, ref)
            if len(hits) > 1:
                line.note += " The receipt record is duplicated in cash activity; counted once."
            lines.append(line)
            lines += extra
            continue
        lines.append(line)
    if history_hold:
        holds.append(history_hold)
    for r in receipts:
        if r.fact_id not in used_receipts:
            lines.append(BridgeLine(
                key=f"unmatched:{r.fact_id}", label=f"Unmatched receipt, {r.text or 'no reference'}",
                observed=r.amount, treatment="Pending: no matching source", status="PENDING",
                note="A cash receipt with no matching distribution on a partnership extract. Not included.",
                fact_ids=[r.fact_id]))
            holds.append(f"Unmatched receipt {r.text or r.fact_id} of {usd(r.amount)} is pending.")
    for r in other_owner:
        lines.append(BridgeLine(
            key=f"other-owner:{r.fact_id}", label=f"Receipt for another owner ({r.subject})",
            observed=r.amount, treatment="Excluded: different owner", status="EXCLUDED",
            fact_ids=[r.fact_id]))

    # --- deductions
    taxes = tax_amount("cash_taxes")
    lines.append(BridgeLine(
        key="taxes", label="Personal cash taxes", observed=taxes.amount if taxes else None,
        included=-taxes.amount if taxes else None, treatment="Deduct once",
        status="OK" if taxes else "MISSING", fact_ids=[taxes.fact_id] if taxes else []))
    if not taxes:
        holds.append("Personal cash taxes are missing.")

    b_subj, b_year = fs.one("subject_id", "personal_budget"), fs.one("year", "personal_budget")
    living = fs.one("living_costs", "personal_budget")
    if not (b_subj and b_subj.text == subject and b_year and b_year.text == period):
        living = None
    b_note = fs.one("budget_note", "personal_budget")
    lines.append(BridgeLine(
        key="living", label="Living costs", observed=living.amount if living else None,
        included=-living.amount if living else None, treatment="Deduct once",
        status="OK" if living else "MISSING",
        note=(b_note.text if (living and b_note) else ""),
        fact_ids=[f.fact_id for f in (living, b_note) if f] if living else []))
    if not living:
        holds.append("Living costs are missing.")

    # --- denominator
    all_ds = fs.find("personal_debt_service")
    mine = [f for f in all_ds if f.subject == subject and f.period == period]
    for f in all_ds:
        if f not in mine:
            lines.append(BridgeLine(
                key=f"other-ds:{f.fact_id}", label=f"Debt service of {f.subject} ({f.period}): {f.text}",
                observed=f.amount, treatment="Excluded: other obligor or period", status="EXCLUDED",
                note="Belongs to another obligor or period. Left out of the personal calculation.",
                fact_ids=[f.fact_id]))
    ds = sum((f.amount for f in mine), Decimal(0)) if mine else None
    lines.append(BridgeLine(
        key="debt_service", label="Annual personal debt service", observed=ds, included=None,
        treatment="Denominator only", status="OK" if mine else "MISSING",
        fact_ids=[f.fact_id for f in mine]))
    if not mine:
        holds.append("Personal obligations are missing.")

    # --- a negative input is a data problem, not a number to use
    negative_ds = [f for f in mine if f.amount < 0]
    for ln in lines:
        bad_ds = ln.key == "debt_service" and negative_ds
        if ln.status == "OK" and ((ln.observed is not None and ln.observed < 0) or bad_ds):
            ln.status, ln.treatment, ln.included = "CONFLICT", "Pending: negative amount", None
            ln.note = "A negative amount was read for this line. It is not used until an analyst resolves it."
            holds.append(f"{ln.label}: negative amount in the source.")
    if negative_ds:
        ds = None

    # --- overrides stay separate from the observed value
    for ov in res.overrides:
        ln = res.line(ov.line_key)
        if ln is None:
            raise ValueError(f"Override targets unknown line {ov.line_key}.")
        ln.override = ov
        if ln.key == "debt_service":
            ds = ov.amount
        elif ln.included is not None:
            ln.included = ov.amount if ln.included >= 0 else -ov.amount
        ln.note = (ln.note + " " if ln.note else "") + (
            f"Override by {ov.reviewer_id}: {usd(ov.amount)} used in place of observed "
            f"{usd(ln.observed)}. Reason: {ov.reason}")

    # --- arithmetic
    inflow_lines = [ln for ln in lines if ln.included is not None and ln.included > 0]
    core = {ln.key: ln for ln in lines}
    have_core = all(core[k].included is not None for k in ("wages", "taxes", "living"))
    if have_core:
        subtotal = sum((ln.included for ln in lines if ln.included is not None), Decimal(0))
    pending = [ln for ln in lines if ln.status in ("PENDING", "CONFLICT")]
    res.debt_service = ds
    res.supporting_fact_ids = list(dict.fromkeys(
        i for ln in lines for i in ln.fact_ids + ln.recurrence_fact_ids))
    source_errors = list(blocking or []) + [
        f"Evidence validation failed at {f.locator()} ({f.field}): {f.validation_note}" for f in fs.failed()]
    if source_errors:
        res.status = "HOLD"
        holds.extend(source_errors)
        holds.append("Source validation failed. No subtotal or coverage is asserted.")
    elif not have_core or ds is None:
        res.status = "INCOMPLETE"
    elif pending:
        res.status = "HOLD"
        res.provisional_subtotal = subtotal
    else:
        res.gross_inflow = sum((ln.included for ln in inflow_lines), Decimal(0))
        res.available = subtotal
        if ds == 0:
            res.status = "COVERAGE UNDEFINED"
            holds.append("Debt service is zero, so coverage is undefined (N/A).")
        else:
            res.status = "COMPLETE"
            res.coverage = divide(subtotal, ds)
            res.surplus = subtotal - ds
    if res.status in ("HOLD", "INCOMPLETE"):
        res.next_actions = [f"Resolve: {h}" for h in holds]
    else:
        notes = [f"Note: {h}" for h in holds] + [f"Disclosed: {x}" for x in res.disclosures]
        res.next_actions = notes or [f"No open items under {POLICY_VERSION}."]
    return res


def bridge_text(res: CashFlowResult) -> str:
    """The arithmetic bridge in one line, built from the same lines as the table."""
    parts = []
    for ln in res.lines:
        if ln.included is None:
            continue
        sign = "-" if ln.included < 0 else "+"
        parts.append(f"{sign} {usd(abs(ln.included))} {ln.label}")
    body = " ".join(parts).lstrip("+ ").strip()
    if res.status == "COMPLETE":
        return (f"{body} = {usd(res.available)} available before debt service. "
                f"{usd(res.available)} / {usd(res.debt_service)} = {ratio(res.coverage)}. "
                f"Surplus after debt service {usd(res.surplus)}.")
    if res.status == "COVERAGE UNDEFINED":
        return f"{body} = {usd(res.available)} available. Debt service is $0, so coverage is N/A."
    if res.status == "HOLD" and res.provisional_subtotal is not None:
        return (f"{body} = {usd(res.provisional_subtotal)} provisional subtotal. "
                "Final coverage is suppressed until pending items are resolved.")
    if res.status == "HOLD":
        return "Hold: source validation failed or an input is unusable. No subtotal or coverage is asserted."
    return "Incomplete: required inputs are missing. No subtotal or coverage is asserted."


def export_csv(res: CashFlowResult, facts: list[Fact]) -> str:
    by_id = {f.fact_id: f for f in facts}
    buf = io.StringIO(newline="")
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["line", "period", "observed", "included_in_bridge", "treatment", "status",
                "rule_version", "override_amount", "override_reason", "override_reviewer", "citations", "note",
                "recurrence_test", "recurrence_citations"])
    for ln in res.lines:
        cites = " | ".join(f"{by_id[i].locator()}: {by_id[i].snippet}" for i in ln.fact_ids if i in by_id)
        rec = " | ".join(f"{by_id[i].locator()}: {by_id[i].snippet}" for i in ln.recurrence_fact_ids if i in by_id)
        is_dist = ln.key.startswith("distribution:")
        ov = ln.override
        w.writerow([ln.label, res.period, "" if ln.observed is None else ln.observed,
                    "" if ln.included is None else ln.included, ln.treatment, ln.status, res.policy_version,
                    ov.amount if ov else "", ov.reason if ov else "", ov.reviewer_id if ov else "",
                    cites, ln.note, RECURRENCE_RULE if is_dist else "", rec])
    for label, v in (("Gross cash inflow", res.gross_inflow), ("Available before debt service", res.available),
                     ("Provisional subtotal", res.provisional_subtotal), ("Personal coverage", res.coverage),
                     ("Surplus after debt service", res.surplus)):
        w.writerow([label, res.period, "" if v is None else v, "", "Result", res.status,
                    res.policy_version, "", "", "", "", "", "", ""])
    return buf.getvalue()
