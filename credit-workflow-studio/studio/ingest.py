"""Ingest and classify a fixture ZIP. Document contents are data only."""
from __future__ import annotations

import csv
import hashlib
import io
import json
import zipfile
from dataclasses import dataclass, field, replace
from pathlib import Path

import pdfplumber

from .evidence import Issue

class PacketError(ValueError):
    """The archive cannot be opened or is outside the fixture limits."""


MAX_MEMBERS = 40
MAX_TOTAL_BYTES = 10 * 1024 * 1024

TITLE_TYPES = {
    "FACILITY TERMS SUMMARY": "facility_terms",
    "ACCOUNT STATEMENT": "account_statement",
    "TRUSTEE AUTHORIZATION EXTRACT": "trustee_authorization",
    "INDIVIDUAL TAX RETURN EXTRACT": "tax_return",
    "PARTNERSHIP ALLOCATION AND DISTRIBUTION EXTRACT": "partnership_extract",
    "PERSONAL BUDGET STATEMENT": "personal_budget",
    "APPROVED CREDIT REVIEW": "approved_review",
    # acquisition demo
    "OFFERING MEMORANDUM SUMMARY": "offering_memorandum",
    "BASIC LEASE PROVISIONS": "lease_provisions",
    "FINANCING TERM SHEET": "financing_term_sheet",
    # Prose documents. They are recognised by title so they can be routed, but the
    # rules parser does not read them (see studio/lease_ai.py).
    "INDUSTRIAL LEASE AGREEMENT": "lease_prose",
    "FIRST AMENDMENT TO LEASE": "lease_amendment_prose",
}
CSV_TYPES = {
    ("date", "account_alias", "owner_id", "counterparty_id", "event_ref", "description", "amount"): "cash_activity",
    ("obligor_id", "obligation", "year", "annual_debt_service"): "personal_obligations",
    ("obligor_id", "period_start", "period_end", "category", "line_item", "amount"): "operating_statement",
    ("obligor_id", "loan_id", "period_month", "principal", "interest", "total_payment"): "debt_schedule",
    ("as_of", "suite", "tenant", "sf", "lease_start", "lease_end", "annual_base_rent_psf",
     "monthly_base_rent", "recovery_type"): "rent_roll",
    ("month", "category", "line_item", "amount"): "t12_monthly",
}


@dataclass
class SourceDoc:
    filename: str
    digest: str
    kind: str  # pdf | csv | other
    data: bytes
    doc_type: str = "unsupported"
    pages: list[str] = field(default_factory=list)       # PDF text per page
    header: list[str] = field(default_factory=list)      # CSV header
    rows: list[dict[str, str]] = field(default_factory=list)
    raw_rows: list[str] = field(default_factory=list)    # CSV record text, aligned with rows
    unsupported_reason: str = ""


@dataclass
class Packet:
    name: str
    path: str
    docs: list[SourceDoc]
    issues: list[Issue] = field(default_factory=list)
    duplicate_digests: dict[str, list[str]] = field(default_factory=dict)

    @property
    def packet_hash(self) -> str:
        h = hashlib.sha256()
        for d in sorted(self.docs, key=lambda d: d.filename):
            h.update(f"{d.filename}:{d.digest}\n".encode())
        return h.hexdigest()

    def doc_by_digest(self, digest: str) -> SourceDoc | None:
        return next((d for d in self.docs if d.digest == digest), None)

    def of_type(self, doc_type: str) -> list[SourceDoc]:
        return [d for d in self.docs if d.doc_type == doc_type]

    def without(self, *filenames: str) -> "Packet":
        """A labelled test scenario: the same packet with documents removed."""
        return replace(self, name=f"{self.name} (test: without {', '.join(filenames)})",
                       docs=[d for d in self.docs if d.filename not in filenames])


def _read_pdf(doc: SourceDoc) -> None:
    try:
        with pdfplumber.open(io.BytesIO(doc.data)) as pdf:
            doc.pages = [(p.extract_text() or "") for p in pdf.pages]
    except Exception as exc:  # unreadable file is an unsupported document, not a crash
        doc.unsupported_reason = f"PDF could not be read ({type(exc).__name__})."
        return
    if not any(p.strip() for p in doc.pages):
        doc.unsupported_reason = "No text layer found. Scanned pages are not supported."
        return
    first = doc.pages[0].strip().splitlines()
    if not first:
        doc.unsupported_reason = "The first page has no text. Unfamiliar layout."
        return
    title = first[0].strip()
    doc.doc_type = TITLE_TYPES.get(title, "unsupported")
    if doc.doc_type == "unsupported":
        doc.unsupported_reason = f"Unfamiliar layout (title: {title[:60]!r})."


def _read_csv(doc: SourceDoc) -> None:
    try:
        text = doc.data.decode("utf-8")
    except UnicodeDecodeError:
        doc.unsupported_reason = "CSV is not UTF-8 text."
        return
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        doc.unsupported_reason = "CSV is empty."
        return
    doc.header = next(csv.reader([lines[0]]))
    doc.doc_type = CSV_TYPES.get(tuple(doc.header), "unsupported")
    if doc.doc_type == "unsupported":
        doc.unsupported_reason = f"Unfamiliar CSV columns: {', '.join(doc.header)[:80]}."
        return
    for ln in lines[1:]:
        values = next(csv.reader([ln]))
        if len(values) != len(doc.header):
            doc.doc_type = "unsupported"
            doc.unsupported_reason = "CSV row has an unexpected number of columns."
            doc.rows, doc.raw_rows = [], []
            return
        doc.rows.append(dict(zip(doc.header, values)))
        doc.raw_rows.append(ln)


def load_packet(path: str | Path) -> Packet:
    path = Path(path)
    issues: list[Issue] = []
    docs: list[SourceDoc] = []
    try:
        zf = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as exc:
        raise PacketError(f"{path.name} could not be opened as a ZIP archive ({type(exc).__name__}).") from exc
    with zf as z:
        infos = z.infolist()
        if len(infos) > MAX_MEMBERS or sum(i.file_size for i in infos) > MAX_TOTAL_BYTES:
            raise PacketError("Archive exceeds the fixture size limits.")
        manifest: dict[str, str] | None = None
        if "manifest.json" in z.namelist():
            try:
                entries = json.loads(z.read("manifest.json"))["files"]
                manifest = {str(f["name"]): str(f["sha256"]) for f in entries}
            except (ValueError, KeyError, TypeError):
                manifest = {}
                issues.append(Issue(code="manifest_invalid", blocking=True,
                                    message="manifest.json is malformed. Fixture integrity cannot be established."))
        else:
            issues.append(Issue(code="manifest_missing", blocking=True,
                                message="No manifest.json. Fixture integrity cannot be established."))
        for info in infos:
            name = info.filename
            if name == "manifest.json" or info.is_dir():
                continue
            if "/" in name or "\\" in name or name.startswith("."):
                issues.append(Issue(code="unsafe_path", blocking=True, filename=name,
                                    message=f"{name}: nested paths are not accepted."))
                continue
            try:
                data = z.read(info)
            except Exception as exc:  # encrypted or damaged member
                issues.append(Issue(code="unreadable_member", blocking=True, filename=name,
                                    message=f"{name} could not be read from the archive ({type(exc).__name__})."))
                continue
            digest = hashlib.sha256(data).hexdigest()
            ext = name.rsplit(".", 1)[-1].lower()
            doc = SourceDoc(filename=name, digest=digest, data=data,
                            kind=ext if ext in ("pdf", "csv") else "other")
            if manifest is not None:
                if name not in manifest:
                    issues.append(Issue(code="not_in_manifest", blocking=True, filename=name,
                                        message=f"{name} is not listed in the manifest."))
                elif manifest[name] != digest:
                    issues.append(Issue(code="hash_mismatch", blocking=True, filename=name,
                                        message=f"{name} does not match its manifest SHA-256."))
            if doc.kind == "pdf":
                _read_pdf(doc)
            elif doc.kind == "csv":
                _read_csv(doc)
            else:
                doc.unsupported_reason = "Only text-based PDF and CSV files are supported."
            if doc.doc_type == "unsupported":
                issues.append(Issue(code="unsupported_document", filename=name,
                                    message=f"{name}: unsupported document. {doc.unsupported_reason}"))
            docs.append(doc)
        for name in (manifest or {}):
            if name not in z.namelist():
                issues.append(Issue(code="missing_file", blocking=True, filename=name,
                                    message=f"{name} is listed in the manifest but absent."))
    by_digest: dict[str, list[str]] = {}
    for d in docs:
        by_digest.setdefault(d.digest, []).append(d.filename)
    dupes = {k: v for k, v in by_digest.items() if len(v) > 1}
    return Packet(name=path.name, path=str(path), docs=docs, issues=issues, duplicate_digests=dupes)
