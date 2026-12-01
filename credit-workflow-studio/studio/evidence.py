"""Shared evidence types used by every workflow."""
from __future__ import annotations

import hashlib
from datetime import date
from decimal import ROUND_DOWN, Decimal
from typing import Literal

from pydantic import BaseModel, Field

PROVENANCE = "deterministic-parser/1"


def usd(v: Decimal | None) -> str:
    if v is None:
        return "n/a"
    v = Decimal(v)
    body = f"{abs(v):,.0f}" if v == v.to_integral_value() else f"{abs(v):,.2f}"
    return f"-${body}" if v < 0 else f"${body}"


def ratio(v: Decimal | None) -> str:
    return "N/A" if v is None else f"{v:.2f}x"


def divide(n: Decimal, d: Decimal) -> Decimal:
    """A ratio for display, rounded down to two decimals. A coverage ratio is never
    rounded up, so the shown figure cannot look better than the evidence. Tests
    against a minimum use the unrounded quotient, not this value."""
    return (n / d).quantize(Decimal("0.01"), rounding=ROUND_DOWN)


class Issue(BaseModel):
    code: str
    message: str
    blocking: bool = False
    filename: str | None = None


class Fact(BaseModel):
    """One extracted value with the evidence that supports it."""

    fact_id: str
    field: str
    subject: str
    period: str | None = None
    unit: Literal["USD", "ratio", "date", "text", "number", "pct"]
    amount: Decimal | None = None
    text: str | None = None
    day: date | None = None
    attrs: dict[str, str] = Field(default_factory=dict)
    doc_digest: str
    filename: str
    doc_type: str
    page: int | None = None
    row: int | None = None
    snippet: str
    provenance: str = PROVENANCE
    validation: Literal["valid", "failed", "unvalidated"] = "unvalidated"
    validation_note: str = ""

    def display(self) -> str:
        if self.unit == "USD":
            return usd(self.amount) if self.amount is not None else f"unparsed: {self.text}"
        if self.unit == "ratio":
            return ratio(self.amount) if self.amount is not None else f"unparsed: {self.text}"
        if self.unit == "date":
            return self.day.isoformat() if self.day else f"unparsed: {self.text}"
        if self.unit == "number":
            return f"{self.amount:,.0f}" if self.amount is not None else f"unparsed: {self.text}"
        if self.unit == "pct":       # stored as a fraction: 0.065 is 6.50%
            return f"{self.amount * 100:.2f}%" if self.amount is not None else f"unparsed: {self.text}"
        return self.text or ""

    def locator(self) -> str:
        where = f"page {self.page}" if self.page else f"row {self.row}"
        return f"{self.filename}, {where}"

    def citation(self) -> dict:
        return {
            "fact_id": self.fact_id,
            "filename": self.filename,
            "page": self.page,
            "row": self.row,
            "snippet": self.snippet,
            "doc_digest": self.doc_digest,
            "validation": self.validation,
        }


def make_fact_id(digest: str, field: str, page: int | None, row: int | None, snippet: str) -> str:
    raw = f"{digest}|{field}|{page}|{row}|{snippet}"
    return hashlib.sha256(raw.encode()).hexdigest()[:12]


class FactSet:
    """Lookup helpers over a list of facts. Failed facts never satisfy a lookup,
    so a value that did not validate is treated as missing, not as zero."""

    def __init__(self, facts: list[Fact]):
        self.facts = facts
        self.by_id = {f.fact_id: f for f in facts}

    def find(self, field: str, doc_type: str | None = None, digest: str | None = None) -> list[Fact]:
        return [
            f for f in self.facts
            if f.field == field and f.validation != "failed"
            and (doc_type is None or f.doc_type == doc_type)
            and (digest is None or f.doc_digest == digest)
        ]

    def one(self, field: str, doc_type: str | None = None, digest: str | None = None) -> Fact | None:
        hits = self.find(field, doc_type, digest)
        return hits[0] if len(hits) == 1 else None

    def failed(self) -> list[Fact]:
        return [f for f in self.facts if f.validation == "failed"]


def md_safe(text) -> str:
    """Make document or reviewer text safe to place in rendered Markdown: no LaTeX
    from dollar signs, no images, links or raw HTML."""
    out = str(text).replace("<", "&lt;").replace("![", "!\\[").replace("](", "]\\(")
    return out.replace("$", "\\$")
