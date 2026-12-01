"""Policy DEMO-LIQ-1: documented accessible guarantor liquidity.

Fictional teaching policy. It measures what the packet documents as
accessible. It does not estimate total wealth and it never approves or
denies a loan.
"""
from __future__ import annotations

from collections import Counter
from datetime import date
from decimal import Decimal

from pydantic import BaseModel, Field

from .evidence import Fact, FactSet, usd
from .ingest import Packet

POLICY_VERSION = "DEMO-LIQ-1"

# Treatment comes from the explicit account note only. A title containing the
# word "trust" decides nothing. Any other wording goes to an analyst.
NOTE_RULES = {
    "No restrictions on withdrawal.": "unrestricted",
    "Distributions require trustee approval.": "trustee_approval",
}
# The same holds for an authorization: metadata (account, amount, dates) is not
# enough. The operative sentence must be the wording this policy knows, and the
# signer must be the trustee named in the account's registered title.
AUTH_TEXT_RULES = {
    "Trustee authorizes distribution on demand up to the authorized amount.": "on_demand_up_to_amount",
}
QUALIFIES, PARTIAL, NOT_DOCUMENTED, REVIEW = (
    "QUALIFIES", "PARTIALLY DOCUMENTED", "NOT DOCUMENTED AS ACCESSIBLE", "ANALYST REVIEW")


class AccountRow(BaseModel):
    alias: str
    filename: str
    owner: str | None = None
    beneficiary: str | None = None
    statement_date: date | None = None
    reported: Decimal | None = None
    documented: Decimal = Decimal(0)
    unresolved: Decimal | None = None
    disposition: str = REVIEW
    reasons: list[str] = Field(default_factory=list)
    requested_support: list[str] = Field(default_factory=list)
    evidence: dict[str, str] = Field(default_factory=dict)  # label -> fact_id


class LiquidityResult(BaseModel):
    policy_version: str = POLICY_VERSION
    packet_name: str
    packet_hash: str
    guarantor: str | None = None
    test_date: date | None = None
    threshold: Decimal | None = None
    term_evidence: dict[str, str] = Field(default_factory=dict)
    rows: list[AccountRow] = Field(default_factory=list)
    reported_total: Decimal | None = None
    documented_total: Decimal | None = None
    unresolved_total: Decimal | None = None
    shortfall: Decimal | None = None      # threshold minus documented, when positive
    headroom: Decimal | None = None       # documented minus threshold, when not negative
    status: str = "INCOMPLETE"
    finding: str = ""
    review_items: list[str] = Field(default_factory=list)
    next_actions: list[str] = Field(default_factory=list)
    supporting_fact_ids: list[str] = Field(default_factory=list)


def _group(fs: FactSet, digest: str) -> tuple[dict[str, Fact], list[str]]:
    """Facts of one document by field. A field that appears more than once is
    dropped and reported, so a second (possibly hidden) line can never win."""
    g: dict[str, Fact] = {}
    dups: set[str] = set()
    for f in fs.facts:
        if f.doc_digest != digest or f.validation == "failed":
            continue
        if f.field in g:
            dups.add(f.field)
        g[f.field] = f
    for name in dups:
        del g[name]
    return g, sorted(dups)


def _authorizations(fs: FactSet) -> list[dict[str, Fact]]:
    """One field map per authorization. A field stated more than once is dropped by
    _group, so the authorization then fails the completeness check below."""
    digests = dict.fromkeys(f.doc_digest for f in fs.facts if f.doc_type == "trustee_authorization")
    return [_group(fs, d)[0] for d in digests]


def run_liquidity(packet: Packet, facts: list[Fact]) -> LiquidityResult:
    fs = FactSet(facts)
    res = LiquidityResult(packet_name=packet.name, packet_hash=packet.packet_hash)
    used: list[str] = []

    for label, field in (("Test date", "test_date"), ("Threshold", "min_liquidity"),
                         ("Guarantor", "guarantor_name")):
        f = fs.one(field, "facility_terms")
        if f:
            res.term_evidence[label] = f.fact_id
            used.append(f.fact_id)
    for i, f in enumerate(fs.find("eligibility", "facility_terms"), 1):
        res.term_evidence[f"Eligibility rule {i}"] = f.fact_id
    t_date, t_min, t_name = (fs.one(x, "facility_terms") for x in ("test_date", "min_liquidity", "guarantor_name"))
    res.test_date = t_date.day if t_date else None
    res.threshold = t_min.amount if t_min else None
    res.guarantor = t_name.text if t_name else None

    for names in packet.duplicate_digests.values():
        res.review_items.append(
            f"Duplicate document digest: {', '.join(names)} are byte-identical. Counted once.")
    for f in fs.failed():
        res.review_items.append(f"Evidence validation failed at {f.locator()} ({f.field}): {f.validation_note}")

    auths = _authorizations(fs)
    stmt_digests = dict.fromkeys(d.digest for d in packet.of_type("account_statement"))
    groups = {d: _group(fs, d) for d in stmt_digests}
    alias_count = Counter(g["account_alias"].text for g, _ in groups.values() if "account_alias" in g)
    for digest in stmt_digests:
        doc = packet.doc_by_digest(digest)
        g, dups = groups[digest]
        alias = g["account_alias"].text if "account_alias" in g else doc.filename
        row = AccountRow(alias=alias, filename=doc.filename)
        if dups:
            row.reasons.append("The statement shows more than one value for: " + ", ".join(dups)
                               + ". Contradictory content is not interpreted.")
        for label, field in (("Balance", "ending_balance"), ("Owner", "registered_owner"),
                             ("Beneficiary", "named_beneficiary"), ("Statement date", "statement_date"),
                             ("Account note", "account_note")):
            if field in g:
                row.evidence[label] = g[field].fact_id
        used += list(row.evidence.values())
        row.owner = g["registered_owner"].text if "registered_owner" in g else None
        row.beneficiary = g["named_beneficiary"].text if "named_beneficiary" in g else None
        row.statement_date = g["statement_date"].day if "statement_date" in g else None
        row.reported = g["ending_balance"].amount if "ending_balance" in g else None
        _dispose(row, g, auths, res, alias_count[alias] > 1, used)
        if row.reported is not None:
            row.unresolved = row.reported - row.documented
        res.rows.append(row)

    known = {r.alias for r in res.rows}
    for a in auths:
        alias = a["account_alias"].text if "account_alias" in a else "(no alias)"
        if alias not in known:
            res.review_items.append(
                f"Authorization references {alias}, which matches no statement in the packet. Not applied.")

    for doc in packet.docs:
        if doc.doc_type == "unsupported":
            res.review_items.append(f"{doc.filename}: unsupported document. {doc.unsupported_reason}")
    for i in packet.issues:
        if i.blocking:
            res.review_items.append(i.message)

    res.supporting_fact_ids = list(dict.fromkeys(used))
    if fs.failed() or any(i.blocking for i in packet.issues):
        # Source validation failed: no totals and no threshold conclusion are asserted.
        for r in res.rows:
            r.documented, r.unresolved, r.disposition = Decimal(0), r.reported, REVIEW
            r.reasons.insert(0, "Source validation failed for this packet.")
        res.status = "BLOCKED: SOURCE VALIDATION FAILED"
        res.finding = ("Blocked. At least one document failed integrity or evidence validation, so no "
                       "liquidity totals or threshold result are asserted.")
        res.next_actions = ["Obtain an intact packet and rerun the review."]
        return res
    _aggregate(res)
    return res


def _dispose(row: AccountRow, g: dict[str, Fact], auths: list[dict[str, Fact]],
             res: LiquidityResult, conflicted: bool, used: list[str]) -> None:
    missing = [n for n in ("ending_balance", "registered_owner", "statement_date", "account_note") if n not in g]
    if missing:
        row.reasons.append(f"Statement is missing or has unreadable fields: {', '.join(missing)}.")
        return
    if conflicted:
        row.reasons.append("More than one different statement exists for this account alias. "
                           "Conflicting statements need analyst review; none is counted.")
        row.reported = None
        return
    if row.reported <= 0:
        row.reasons.append(f"Reported balance is {usd(row.reported)}. A zero or negative balance is not "
                           "qualified or netted against other accounts.")
        row.reported = None
        return
    if res.test_date is None or res.guarantor is None:
        row.reasons.append("Facility terms are missing the test date or guarantor.")
        return
    if row.statement_date != res.test_date:
        row.reasons.append(f"Statement date {row.statement_date} does not match test date {res.test_date}.")
        row.requested_support.append(f"Statement for {row.alias} dated {res.test_date}.")
        return
    note = g["account_note"].text
    rule = NOTE_RULES.get(note)
    if rule is None:
        row.reasons.append(f"Unfamiliar account note language: \"{note}\". Routed to an analyst.")
        return
    if rule == "unrestricted":
        if row.owner == res.guarantor:
            row.documented, row.disposition = row.reported, QUALIFIES
            row.reasons.append("Titled individually to the guarantor and the statement note shows no restriction.")
        else:
            row.reasons.append(f"Unrestricted, but the registered owner is \"{row.owner}\", not the guarantor.")
        return
    # trustee approval required
    matching = [a for a in auths if "account_alias" in a and a["account_alias"].text == row.alias]
    if not matching:
        row.disposition = NOT_DOCUMENTED
        row.reasons.append("The statement note requires trustee approval and the packet holds no trustee "
                           "authority. A beneficiary name alone does not establish immediate access.")
        row.requested_support.append(
            f"Trustee authorization for {row.alias} stating the amount available to the guarantor "
            f"and effective on {res.test_date}.")
        return
    if len(matching) > 1:
        row.reasons.append("More than one authorization references this account. Conflicting authority is a review item.")
        return
    a = matching[0]
    need = ("authorized_amount", "authorization_date", "valid_through", "beneficiary",
            "trustee", "authorization_text")
    if any(n not in a for n in need):
        row.reasons.append("The authorization is missing, or states more than once, one of: amount, dates, "
                           "beneficiary, trustee or authorization text.")
        return
    for label, n in (("Authorized amount", "authorized_amount"), ("Authorization date", "authorization_date"),
                     ("Authorization valid through", "valid_through"),
                     ("Authorization text", "authorization_text"), ("Authorization trustee", "trustee")):
        row.evidence[label] = a[n].fact_id
        used.append(a[n].fact_id)
    if AUTH_TEXT_RULES.get(a["authorization_text"].text) is None:
        row.reasons.append(f"Unfamiliar authorization language: \"{a['authorization_text'].text}\". "
                           "Matching account, amount and dates do not establish what the trustee authorized. "
                           "Routed to an analyst.")
    elif not (row.owner or "").endswith(", " + a["trustee"].text):
        row.reasons.append(f"The authorization is signed by \"{a['trustee'].text}\", who is not the trustee named "
                           f"in the registered owner \"{row.owner}\".")
    elif a["beneficiary"].text != res.guarantor:
        row.reasons.append("The authorization names a different beneficiary than the guarantor.")
    elif not (a["authorization_date"].day <= res.test_date <= a["valid_through"].day):
        row.reasons.append(
            f"The authorization is not in effect on the test date (dated {a['authorization_date'].day}, "
            f"valid through {a['valid_through'].day}). Stale authority is a review item, not an override.")
        row.requested_support.append(f"Current trustee authorization for {row.alias}.")
    elif a["authorized_amount"].amount <= 0:
        row.reasons.append(f"Authorized amount {usd(a['authorized_amount'].amount)} is not a positive amount.")
    elif a["authorized_amount"].amount > row.reported:
        row.reasons.append(
            f"Authorized amount {usd(a['authorized_amount'].amount)} exceeds the reported balance "
            f"{usd(row.reported)}. A supported amount cannot exceed the balance.")
    else:
        row.documented = a["authorized_amount"].amount
        row.disposition = QUALIFIES if row.documented == row.reported else PARTIAL
        row.reasons.append(
            f"Trustee authorization supports {usd(row.documented)} of {usd(row.reported)}. "
            "Only the specifically authorized amount qualifies.")
        if row.documented < row.reported:
            row.requested_support.append(
                f"Authority for the remaining {usd(row.reported - row.documented)} in {row.alias}, if relied on.")


def _aggregate(res: LiquidityResult) -> None:
    counted = [r for r in res.rows if r.reported is not None]
    for r in res.rows:
        if r.disposition == REVIEW:
            res.review_items.append(f"{r.alias}: {' '.join(r.reasons)}")
    if not counted or res.threshold is None:
        res.finding = "Incomplete: facility terms or statements could not be read. No totals are asserted."
        res.next_actions = ["Obtain a readable facility terms summary and account statements."]
        return
    res.reported_total = sum((r.reported for r in counted), Decimal(0))
    res.documented_total = sum((r.documented for r in counted), Decimal(0))
    res.unresolved_total = res.reported_total - res.documented_total
    gap = res.threshold - res.documented_total
    if gap > 0:
        res.shortfall = gap
        res.status = "VERIFICATION REQUIRED"
        res.finding = (
            f"Documented accessible liquidity is {usd(res.documented_total)} against a {usd(res.threshold)} "
            f"threshold: a {usd(gap)} evidence shortfall. {usd(res.unresolved_total)} of reported balances is "
            "unverified. This is a documentation gap. It is not a conclusion about the guarantor's total wealth.")
    else:
        res.headroom = -gap
        res.status = "THRESHOLD SUPPORTED BY DOCUMENTATION"
        res.finding = (
            f"Documented accessible liquidity is {usd(res.documented_total)}, which supports the "
            f"{usd(res.threshold)} threshold by {usd(res.headroom)}. {usd(res.unresolved_total)} of reported "
            "balances remains unverified.")
    if res.review_items:
        res.status += "; ANALYST REVIEW ITEMS OPEN"
    res.next_actions = [s for r in res.rows for s in r.requested_support]
    if res.review_items:
        res.next_actions.append("Analyst to resolve the listed review items.")
    if not res.next_actions:
        res.next_actions = ["No further support requested under DEMO-LIQ-1."]


def finding_markdown(res: LiquidityResult, facts: list[Fact], actions: list[dict]) -> str:
    """One-page analyst finding with document references and requested support."""
    by_id = {f.fact_id: f for f in facts}

    def cite(fid: str | None) -> str:
        f = by_id.get(fid or "")
        return f"{f.locator()}: \"{f.snippet}\"" if f else "no source"

    out = [
        "# Analyst finding: guarantor liquidity",
        "",
        "Synthetic teaching example. All parties and amounts are fictional.",
        f"Policy {res.policy_version}. Packet {res.packet_name} ({res.packet_hash[:12]}). "
        "Extraction: deterministic rules, no model inference.",
        "",
        f"- Guarantor: {res.guarantor or 'not read'}",
        f"- Test date: {res.test_date or 'not read'} ({cite(res.term_evidence.get('Test date'))})",
        f"- Threshold: {usd(res.threshold)} ({cite(res.term_evidence.get('Threshold'))})",
        f"- Status: {res.status}",
        "",
        "## Accounts",
        "",
        "| Account | Reported | Documented accessible | Unresolved | Disposition |",
        "| --- | ---: | ---: | ---: | --- |",
    ]
    for r in res.rows:
        out.append(f"| {r.alias} | {usd(r.reported)} | {usd(r.documented)} | {usd(r.unresolved)} | {r.disposition} |")
    out.append(f"| Total | {usd(res.reported_total)} | {usd(res.documented_total)} | {usd(res.unresolved_total)} | |")
    out += ["", "## Finding", "", res.finding, "", "## Basis by account", ""]
    for r in res.rows:
        out.append(f"**{r.alias}** ({r.disposition}). {' '.join(r.reasons)}")
        for label, fid in r.evidence.items():
            out.append(f"- {label}: {cite(fid)}")
        out.append("")
    if res.review_items:
        out += ["## Analyst review items", ""] + [f"- {x}" for x in res.review_items] + [""]
    out += ["## Requested support and next actions", ""] + [f"- {x}" for x in res.next_actions] + [""]
    if actions:
        out += ["## Analyst actions on record", ""]
        for a in actions:
            out.append(f"- {a['created_at']} | {a['reviewer']} | {a['action']} | shortfall at the time: "
                       f"{a['shortfall']} | quote: \"{a['quote']}\" | note: {a['note'] or 'none'}")
        out.append("")
    out.append("This finding addresses documentation only. It is not an approval or a denial of credit.")
    return "\n".join(out)
