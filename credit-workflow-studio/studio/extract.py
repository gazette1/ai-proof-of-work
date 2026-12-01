"""Deterministic extraction of typed facts from the supported teaching documents.

Each fact keeps the exact source line (PDF) or record (CSV) it came from.
Text in a document is never executed or interpreted as an instruction.
"""
from __future__ import annotations

import re
from datetime import date
from decimal import Decimal, InvalidOperation

from .evidence import Fact, Issue, make_fact_id
from .ingest import Packet, SourceDoc

MONEY, DATE, TEXT, RATIO, PARTY, RATIO_OR_TEXT = "money", "date", "text", "ratio", "party", "ratio_or_text"

PDF_FIELDS: dict[str, dict[str, tuple[str, str]]] = {
    "facility_terms": {
        "Borrower": ("borrower", PARTY),
        "Guarantor": ("guarantor", PARTY),
        "Loan": ("loan_ref", TEXT),
        "Liquidity test date": ("test_date", DATE),
        "Minimum guarantor liquidity": ("min_liquidity", MONEY),
        "Liquidity policy": ("liquidity_policy", TEXT),
        "Eligibility": ("eligibility", TEXT),
        "Minimum property DSCR": ("min_dscr", RATIO),
    },
    "account_statement": {
        "Account alias": ("account_alias", TEXT),
        "Registered owner": ("registered_owner", TEXT),
        "Named beneficiary": ("named_beneficiary", TEXT),
        "Statement date": ("statement_date", DATE),
        "Ending balance": ("ending_balance", MONEY),
        "Account note": ("account_note", TEXT),
    },
    "trustee_authorization": {
        "Account alias": ("account_alias", TEXT),
        "Trustee": ("trustee", TEXT),
        "Beneficiary": ("beneficiary", TEXT),
        "Authorized amount": ("authorized_amount", MONEY),
        "Authorization date": ("authorization_date", DATE),
        "Valid through": ("valid_through", DATE),
        "Authorization text": ("authorization_text", TEXT),
    },
    "tax_return": {
        "Taxpayer": ("taxpayer", PARTY),
        "Tax year": ("tax_year", TEXT),
        "Wages": ("wages", MONEY),
        "Ordinary partnership income": ("passthrough_income", MONEY),
        "Total tax paid in cash": ("cash_taxes", MONEY),
    },
    "partnership_extract": {
        "Partnership": ("partnership", PARTY),
        "Partner": ("partner", PARTY),
        "Tax year": ("tax_year", TEXT),
        "Ordinary business income allocated": ("ordinary_income", MONEY),
        "Prior-year operating distributions": ("prior_year_distributions", MONEY),
    },
    "personal_budget": {
        "Subject": ("subject", PARTY),
        "Year": ("year", TEXT),
        "Annual living costs": ("living_costs", MONEY),
        "Note": ("budget_note", TEXT),
    },
    "approved_review": {
        "Review period": ("review_period", TEXT),
        "Status": ("review_status", TEXT),
        "Approved by": ("approved_by", TEXT),
        "Approved on": ("approved_on", DATE),
        "Borrower": ("borrower", PARTY),
        "Guarantor": ("guarantor", PARTY),
        "Loan": ("loan_ref", TEXT),
        "Property description": ("property_description", TEXT),
        "Property NOI": ("prior_noi", MONEY),
        "Annual property debt service": ("prior_debt_service", MONEY),
        "Property DSCR": ("prior_dscr", RATIO),
        "Documented guarantor liquidity": ("prior_liquidity", MONEY),
        "Guarantor personal coverage": ("prior_personal_coverage", RATIO_OR_TEXT),
        "Action item": ("action_item", TEXT),
    },
}
# Where a document's subject and period come from, by doc type.
SUBJECT_FIELD = {
    "facility_terms": "guarantor_id", "account_statement": "account_alias",
    "trustee_authorization": "account_alias", "tax_return": "taxpayer_id",
    "partnership_extract": "partner_id", "personal_budget": "subject_id",
    "approved_review": "borrower_id",
}
PERIOD_FIELD = {
    "facility_terms": "test_date", "account_statement": "statement_date",
    "trustee_authorization": "authorization_date", "tax_return": "tax_year",
    "partnership_extract": "tax_year", "personal_budget": "year",
    "approved_review": "review_period",
}
MAX_AMOUNT = Decimal("1e13")
KV = re.compile(r"^([A-Za-z][A-Za-z0-9 \-]{1,60}?):\s*(.+)$")
PARTY_RE = re.compile(r"^(.*\S)\s+\(([A-Z]-\d+)\)$")
DIST_RE = re.compile(r"^Cash distribution (\S+) paid (\d{4}-\d{2}-\d{2})$")
CHAR_RE = re.compile(r"^Distribution (\S+) character$")


def parse_money(s: str) -> Decimal | None:
    m = re.fullmatch(r"(-?\$?|\$-)(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?", s.strip())
    if not m:
        return None
    try:
        v = Decimal(s.replace("$", "").replace(",", "").strip())
    except InvalidOperation:
        return None
    return v if abs(v) < MAX_AMOUNT else None      # absurd magnitudes are unreadable, not data


def parse_date(s: str) -> date | None:
    try:
        return date.fromisoformat(s.strip())
    except ValueError:
        return None


def parse_ratio(s: str) -> Decimal | None:
    m = re.fullmatch(r"(\d+(\.\d+)?)x", s.strip())
    return Decimal(m.group(1)) if m else None


def _typed(kind: str, raw: str) -> dict:
    """Return Fact keyword values for a raw string. Parse failures stay visible."""
    if kind == MONEY:
        v = parse_money(raw)
        return {"unit": "USD", "amount": v} if v is not None else _bad("USD", raw, "a dollar amount")
    if kind == DATE:
        d = parse_date(raw)
        return {"unit": "date", "day": d} if d else _bad("date", raw, "an ISO date")
    if kind == RATIO:
        v = parse_ratio(raw)
        return {"unit": "ratio", "amount": v} if v is not None else _bad("ratio", raw, "a ratio such as 1.25x")
    if kind == RATIO_OR_TEXT:
        v = parse_ratio(raw)
        return {"unit": "ratio", "amount": v} if v is not None else {"unit": "text", "text": raw}
    return {"unit": "text", "text": raw}


def _bad(unit: str, raw: str, expected: str) -> dict:
    return {"unit": unit, "text": raw, "validation": "failed",
            "validation_note": f"Could not read {raw!r} as {expected}."}


def _extract_pdf(doc: SourceDoc) -> list[Fact]:
    fields = PDF_FIELDS[doc.doc_type]
    drafts: list[dict] = []
    for page_no, page in enumerate(doc.pages, 1):
        for line in page.splitlines():
            line = line.strip()
            m = KV.match(line)
            if not m:
                continue
            label, raw = m.group(1).strip(), m.group(2).strip()
            base = {"page": page_no, "snippet": line}
            dm = DIST_RE.match(label) if doc.doc_type == "partnership_extract" else None
            if dm:
                drafts.append({**base, "field": "distribution", **_typed(MONEY, raw),
                               "attrs": {"event_ref": dm.group(1)},
                               "day": parse_date(dm.group(2))})
                continue
            cm = CHAR_RE.match(label) if doc.doc_type == "partnership_extract" else None
            if cm:
                drafts.append({**base, "field": "distribution_character", "unit": "text", "text": raw,
                               "attrs": {"event_ref": cm.group(1)}})
                continue
            if label not in fields:
                continue
            name, kind = fields[label]
            if kind == PARTY:
                pm = PARTY_RE.match(raw)
                if pm:
                    drafts.append({**base, "field": f"{name}_name", "unit": "text", "text": pm.group(1)})
                    drafts.append({**base, "field": f"{name}_id", "unit": "text", "text": pm.group(2)})
                else:
                    drafts.append({**base, "field": f"{name}_id",
                                   **_bad("text", raw, "a party with an ID such as Name (G-01)")})
            else:
                drafts.append({**base, "field": name, **_typed(kind, raw)})

    def lookup(field: str | None) -> str | None:
        for d in drafts:
            if d["field"] == field and d.get("validation") != "failed":
                return d.get("text") or (d["day"].isoformat() if d.get("day") else None)
        return None

    subject = lookup(SUBJECT_FIELD[doc.doc_type]) or doc.filename
    period = lookup(PERIOD_FIELD[doc.doc_type])
    facts = []
    for d in drafts:
        d.setdefault("attrs", {})
        facts.append(Fact(
            fact_id=make_fact_id(doc.digest, d["field"], d["page"], None, d["snippet"]),
            subject=subject, period=period, doc_digest=doc.digest,
            filename=doc.filename, doc_type=doc.doc_type, **d))
    return facts


def _csv_fact(doc: SourceDoc, i: int, field: str, subject: str, period: str, amount_col: str, **kw) -> Fact:
    row = doc.rows[i]
    typed = _typed(MONEY, row[amount_col])
    text = kw.pop("text", None)
    if typed.get("validation") != "failed":
        typed["text"] = text
    return Fact(
        fact_id=make_fact_id(doc.digest, field, None, i + 1, doc.raw_rows[i]),
        field=field, subject=subject, period=period, row=i + 1, snippet=doc.raw_rows[i],
        doc_digest=doc.digest, filename=doc.filename, doc_type=doc.doc_type, **typed, **kw)


def _extract_csv(doc: SourceDoc) -> list[Fact]:
    out = []
    for i, r in enumerate(doc.rows):
        if doc.doc_type == "cash_activity":
            out.append(_csv_fact(doc, i, "cash_receipt", r["owner_id"], r["date"][:4], "amount",
                                 text=r["event_ref"], day=parse_date(r["date"]),
                                 attrs={"counterparty_id": r["counterparty_id"],
                                        "account_alias": r["account_alias"],
                                        "description": r["description"]}))
        elif doc.doc_type == "personal_obligations":
            out.append(_csv_fact(doc, i, "personal_debt_service", r["obligor_id"], r["year"],
                                 "annual_debt_service", text=r["obligation"]))
        elif doc.doc_type == "operating_statement":
            out.append(_csv_fact(doc, i, "operating_line", r["obligor_id"],
                                 f"{r['period_start']}..{r['period_end']}", "amount",
                                 text=r["line_item"], attrs={"category": r["category"]}))
        elif doc.doc_type == "debt_schedule":
            out.append(_csv_fact(doc, i, "debt_payment", r["obligor_id"], r["period_month"],
                                 "total_payment", text=r["loan_id"]))
    return out


def validate_evidence(packet: Packet, facts: list[Fact]) -> list[Issue]:
    """Confirm every fact's snippet is present at its cited location."""
    issues = []
    for f in facts:
        doc = packet.doc_by_digest(f.doc_digest)
        ok = False
        if doc and f.page is not None and 1 <= f.page <= len(doc.pages):
            ok = f.snippet in doc.pages[f.page - 1]
        elif doc and f.row is not None and 1 <= f.row <= len(doc.raw_rows):
            ok = f.snippet == doc.raw_rows[f.row - 1]
        if not ok:
            f.validation = "failed"
            f.validation_note = "Evidence snippet was not found at the cited location."
        elif f.validation == "unvalidated":
            f.validation = "valid"
        if f.validation == "failed":
            issues.append(Issue(code="evidence_validation_failed", blocking=True, filename=f.filename,
                                message=f"{f.locator()}: {f.field}. {f.validation_note}"))
    return issues


def extract_facts(packet: Packet) -> tuple[list[Fact], list[Issue]]:
    """Extract facts from every supported document, once per distinct digest."""
    facts: list[Fact] = []
    seen: set[str] = set()
    for doc in packet.docs:
        if doc.doc_type == "unsupported" or doc.digest in seen:
            continue
        if doc.kind == "pdf" and doc.doc_type not in PDF_FIELDS:
            continue          # acquisition documents are read by studio/acquisition.py
        seen.add(doc.digest)
        facts += _extract_pdf(doc) if doc.kind == "pdf" else _extract_csv(doc)
    return facts, validate_evidence(packet, facts)
