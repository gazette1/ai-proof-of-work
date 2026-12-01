"""Synthetic fixture generator for Credit Workflow Studio.

Builds the four teaching packages under packages/. Every party, account,
amount and document here is invented. The generator depends on no external
file and is never imported by the application: the app reads the PDFs and
CSVs inside the ZIPs at runtime.

Usage:
    python generate_packages.py            # writes packages/*.zip
    python generate_packages.py out_dir    # writes to another folder

To test generalization, change a value in default_spec(), regenerate, and
run the app. Tests build mutated variants in a temp folder through
build_package() and leave the canonical ZIPs untouched.
"""
from __future__ import annotations

import copy
import csv
import hashlib
import io
import json
import sys
import zipfile
from decimal import Decimal
from pathlib import Path

from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

FOOTER = "FICTIONAL TEACHING DOCUMENT. Synthetic data. No real person, account, entity or loan."
G_NAME, G_ID = "Marlowe T. Quill", "G-01"
B_NAME, B_ID = "Harbor Row Flex LLC", "B-01"
P_NAME, P_ID = "Tidewater Flex Partners LP", "P-01"
LOAN_ID = "LOAN-7001"
OPERATING = "Operating distribution"


def money(v) -> str:
    return f"${Decimal(str(v)):,.2f}"


def default_spec() -> dict:
    """Canonical facts. Set a document key to None to omit that document."""
    return {
        "terms": {
            "borrower": f"{B_NAME} ({B_ID})",
            "guarantor": f"{G_NAME} ({G_ID})",
            "loan": LOAN_ID,                      # None omits the Loan line
            "test_date": "2025-12-31",
            "min_liquidity": "500000",
            "min_dscr": "1.25",
        },
        "statements": [
            {
                "file": "statement_acct_1001.pdf",
                "institution": "Lantern Bay Bank (fictional)",
                "alias": "ACCT-1001",
                "owner": G_NAME,
                "beneficiary": "None listed",
                "date": "2025-12-31",
                "balance": "180000",
                "note": "No restrictions on withdrawal.",
            },
            {
                "file": "statement_acct_2002.pdf",
                "institution": "Lantern Bay Bank (fictional)",
                "alias": "ACCT-2002",
                "owner": "Quill Family Trust, Ada Renwick, Trustee",
                "beneficiary": G_NAME,
                "date": "2025-12-31",
                "balance": "650000",
                "note": "Distributions require trustee approval.",
            },
        ],
        "authorizations": [],
        "tax": {
            "taxpayer": f"{G_NAME} ({G_ID})",
            "year": "2025",
            "wages": "180000",
            "passthrough": "90000",
            "source": f"{P_NAME} ({P_ID})",
            "taxes": "35000",
        },
        "k1": {
            "partnership": f"{P_NAME} ({P_ID})",
            "partner": f"{G_NAME} ({G_ID})",
            "year": "2025",
            "ordinary": "90000",
            # character: None omits the line; a list writes one line per entry (for contradiction tests).
            "distributions": [{"ref": "DIST-A", "date": "2025-06-30", "amount": "40000", "character": OPERATING}],
            "prior_year_distributions": "40000",  # None omits the line; a list writes one line per entry
        },
        "receipts": [
            {
                "date": "2025-06-30",
                "account_alias": "ACCT-1001",
                "owner_id": G_ID,
                "counterparty_id": P_ID,
                "event_ref": "DIST-A",
                "description": "Partnership distribution received",
                "amount": "40000.00",
            }
        ],
        "budget": {
            "subject": f"{G_NAME} ({G_ID})",
            "year": "2025",
            "living": "65000",
            "note": "Living costs exclude taxes and debt service.",
        },
        "obligations": [
            {"obligor_id": G_ID, "obligation": "Residence mortgage", "year": "2025", "annual_debt_service": "48000.00"},
            {"obligor_id": G_ID, "obligation": "Vehicle loan", "year": "2025", "annual_debt_service": "12000.00"},
            {"obligor_id": G_ID, "obligation": "Personal line of credit", "year": "2025", "annual_debt_service": "20000.00"},
        ],
        "prior": {
            "period": "FY2024",
            "approved_by": "reviewer-a",
            "approved_on": "2025-03-14",
            "borrower": f"{B_NAME} ({B_ID})",
            "guarantor": f"{G_NAME} ({G_ID})",
            "loan": LOAN_ID,                      # None omits the Loan line
            "description": "Multi-tenant flex industrial park, six buildings (fictional).",
            "noi": "780000",
            "debt_service": "600000",
            "dscr": "1.30x",
            "liquidity": "550000",
            "personal_coverage": "Not tested",
            "action_items": ["Obtain updated rent roll at next review.", "Confirm property insurance renewal."],
        },
        "opstmt": {
            "obligor_id": B_ID,
            "period_start": "2025-01-01",
            "period_end": "2025-12-31",
            "lines": [
                ("income", "Base rent", "1150000.00"),
                ("income", "Expense recoveries", "150000.00"),
                ("expense", "Property taxes", "210000.00"),
                ("expense", "Insurance", "60000.00"),
                ("expense", "Repairs and maintenance", "140000.00"),
                ("expense", "Utilities", "80000.00"),
                ("expense", "Management fee", "90000.00"),
            ],
        },
        "debt": {
            "obligor_id": B_ID,
            "loan_id": LOAN_ID,                   # optional "loan_overrides": {"2025-07": "LOAN-7002"}
            "months": [f"2025-{m:02d}" for m in range(1, 13)],
            "principal": "15000.00",
            "interest": "35000.00",
        },
    }


# ---------------------------------------------------------------- rendering

def pdf(title: str, lines: list[str]) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter, invariant=1)
    c.setTitle(title)

    def footer():
        c.setFont("Helvetica-Oblique", 8)
        c.drawString(72, 54, FOOTER)

    y = 740
    c.setFont("Helvetica-Bold", 14)
    c.drawString(72, y, title)
    y -= 30
    c.setFont("Helvetica", 10)
    for line in lines:
        if y < 90:
            footer()
            c.showPage()
            c.setFont("Helvetica", 10)
            y = 740
        if line:
            c.drawString(72, y, line)
        y -= 17
    footer()
    c.save()
    return buf.getvalue()


def csv_bytes(header: list[str], rows: list[list[str]]) -> bytes:
    buf = io.StringIO(newline="")
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(header)
    w.writerows(rows)
    return buf.getvalue().encode("utf-8")


def _loan_line(d: dict) -> list[str]:
    return [f"Loan: {d['loan']}"] if d.get("loan", LOAN_ID) is not None else []


def _each(v) -> list:
    """A spec value that may be absent (None), single, or a list of repeated lines."""
    return [] if v is None else list(v) if isinstance(v, (list, tuple)) else [v]


def terms_pdf(t: dict, with_dscr: bool) -> bytes:
    lines = [
        "Lender: Demo Lender (fictional)",
        f"Borrower: {t['borrower']}",
        f"Guarantor: {t['guarantor']}",
        *_loan_line(t),
        "",
        f"Liquidity test date: {t['test_date']}",
        f"Minimum guarantor liquidity: {money(t['min_liquidity'])}",
        "Liquidity policy: DEMO-LIQ-1",
        "Eligibility: An unrestricted account titled individually to the guarantor qualifies in full.",
        "Eligibility: A trust-held balance qualifies only up to a current trustee authorization.",
    ]
    if with_dscr:
        lines += ["", f"Minimum property DSCR: {t['min_dscr']}x"]
    return pdf("FACILITY TERMS SUMMARY", lines)


def statement_pdf(s: dict) -> bytes:
    return pdf("ACCOUNT STATEMENT", [
        f"Institution: {s['institution']}",
        f"Account alias: {s['alias']}",
        f"Registered owner: {s['owner']}",
        f"Named beneficiary: {s['beneficiary']}",
        "",
        f"Statement date: {s['date']}",
        f"Ending balance: {money(s['balance'])}",
        "",
        f"Account note: {s['note']}",
    ])


AUTH_TEXT = "Trustee authorizes distribution on demand up to the authorized amount."


def authorization_pdf(a: dict) -> bytes:
    return pdf("TRUSTEE AUTHORIZATION EXTRACT", [
        f"Account alias: {a['alias']}",
        f"Trustee: {a.get('trustee', 'Ada Renwick, Trustee')}",
        f"Beneficiary: {a.get('beneficiary', G_NAME)}",
        "",
        f"Authorized amount: {money(a['amount'])}",
        f"Authorization date: {a['date']}",
        f"Valid through: {a['valid_through']}",
        "",
        f"Authorization text: {a.get('text', AUTH_TEXT)}",
    ])


def tax_pdf(t: dict) -> bytes:
    return pdf("INDIVIDUAL TAX RETURN EXTRACT", [
        f"Taxpayer: {t['taxpayer']}",
        f"Tax year: {t['year']}",
        "",
        f"Wages: {money(t['wages'])}",
        f"Ordinary partnership income: {money(t['passthrough'])}",
        f"Pass-through source: {t['source']}",
        f"Total tax paid in cash: {money(t['taxes'])}",
        "",
        "Simplified teaching extract. Not a complete return.",
    ])


def k1_pdf(k: dict) -> bytes:
    lines = [
        f"Partnership: {k['partnership']}",
        f"Partner: {k['partner']}",
        f"Tax year: {k['year']}",
        "",
        f"Ordinary business income allocated: {money(k['ordinary'])}",
    ]
    for d in k["distributions"]:
        lines.append(f"Cash distribution {d['ref']} paid {d['date']}: {money(d['amount'])}")
        lines += [f"Distribution {d['ref']} character: {c}" for c in _each(d.get("character", OPERATING))]
    for v in _each(k.get("prior_year_distributions", "40000")):
        try:
            lines.append(f"Prior-year operating distributions: {money(v)}")
        except ArithmeticError:                # an unreadable value is written as given, for tests
            lines.append(f"Prior-year operating distributions: {v}")
    lines += ["", "Simplified teaching extract. The allocation is taxable income, not a cash receipt."]
    return pdf("PARTNERSHIP ALLOCATION AND DISTRIBUTION EXTRACT", lines)


def budget_pdf(b: dict) -> bytes:
    return pdf("PERSONAL BUDGET STATEMENT", [
        f"Subject: {b['subject']}",
        f"Year: {b['year']}",
        "",
        f"Annual living costs: {money(b['living'])}",
        f"Note: {b['note']}",
    ])


def prior_pdf(p: dict) -> bytes:
    cov = p["personal_coverage"]
    lines = [
        f"Review period: {p['period']}",
        "Status: Approved",
        f"Approved by: {p['approved_by']}",
        f"Approved on: {p['approved_on']}",
        f"Borrower: {p['borrower']}",
        f"Guarantor: {p['guarantor']}",
        *_loan_line(p),
        "",
        f"Property description: {p['description']}",
        f"Property NOI: {money(p['noi'])}",
        f"Annual property debt service: {money(p['debt_service'])}",
        f"Property DSCR: {p['dscr']}",
        f"Documented guarantor liquidity: {money(p['liquidity'])}",
        f"Guarantor personal coverage: {cov}",
        "",
    ]
    lines += [f"Action item: {a}" for a in p["action_items"]]
    return pdf("APPROVED CREDIT REVIEW", lines)


def opstmt_csv(o: dict) -> bytes:
    return csv_bytes(
        ["obligor_id", "period_start", "period_end", "category", "line_item", "amount"],
        [[o["obligor_id"], o["period_start"], o["period_end"], cat, item, amt] for cat, item, amt in o["lines"]],
    )


def debt_csv(d: dict) -> bytes:
    total = f"{Decimal(d['principal']) + Decimal(d['interest']):.2f}"
    over = d.get("loan_overrides") or {}       # per-month loan id, to build a mixed schedule in tests
    return csv_bytes(
        ["obligor_id", "loan_id", "period_month", "principal", "interest", "total_payment"],
        [[d["obligor_id"], over.get(m, d["loan_id"]), m, d["principal"], d["interest"], total]
         for m in d["months"]],
    )


def receipts_csv(rows: list[dict]) -> bytes:
    h = ["date", "account_alias", "owner_id", "counterparty_id", "event_ref", "description", "amount"]
    return csv_bytes(h, [[r[k] for k in h] for r in rows])


def obligations_csv(rows: list[dict]) -> bytes:
    h = ["obligor_id", "obligation", "year", "annual_debt_service"]
    return csv_bytes(h, [[r[k] for k in h] for r in rows])


# ----------------------------------------------------------------- packages

def liquidity_files(spec: dict, with_dscr: bool = False) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    if spec.get("terms"):
        files["facility_terms.pdf"] = terms_pdf(spec["terms"], with_dscr)
    for s in spec.get("statements") or []:
        files[s["file"]] = statement_pdf(s)
    for i, a in enumerate(spec.get("authorizations") or [], 1):
        files[a.get("file", f"trustee_authorization_{i}.pdf")] = authorization_pdf(a)
    return files


def cash_flow_files(spec: dict) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    if spec.get("tax"):
        files["tax_return_extract.pdf"] = tax_pdf(spec["tax"])
    if spec.get("k1"):
        files["partnership_extract.pdf"] = k1_pdf(spec["k1"])
    if spec.get("receipts") is not None:
        files["cash_activity.csv"] = receipts_csv(spec["receipts"])
    if spec.get("budget"):
        files["personal_budget.pdf"] = budget_pdf(spec["budget"])
    if spec.get("obligations") is not None:
        files["personal_obligations.csv"] = obligations_csv(spec["obligations"])
    return files


def review_files(spec: dict) -> dict[str, bytes]:
    files = {**liquidity_files(spec, with_dscr=True), **cash_flow_files(spec)}
    if spec.get("prior"):
        files["approved_review_2024.pdf"] = prior_pdf(spec["prior"])
    if spec.get("opstmt"):
        files["operating_statement_t12.csv"] = opstmt_csv(spec["opstmt"])
    if spec.get("debt"):
        files["property_debt_schedule.csv"] = debt_csv(spec["debt"])
    return files


def alternative_spec() -> dict:
    spec = default_spec()
    spec["authorizations"] = [
        {"alias": "ACCT-2002", "amount": "380000", "date": "2025-12-15", "valid_through": "2026-03-31"}
    ]
    return spec


BUILDERS = {
    "01_liquidity": liquidity_files,
    "02_cash_flow": cash_flow_files,
    "03_periodic_review": review_files,
    "04_liquidity_alternative": liquidity_files,
}


def write_zip(name: str, files: dict[str, bytes], out_dir: Path) -> Path:
    """Write a deterministic ZIP with a SHA-256 manifest. The manifest holds
    integrity data only, never calculated answers."""
    manifest = {
        "package": name,
        "synthetic": True,
        "notice": FOOTER,
        "files": [
            {"name": n, "sha256": hashlib.sha256(b).hexdigest(), "bytes": len(b)}
            for n, b in sorted(files.items())
        ],
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{name}.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for n, b in sorted({**files, "manifest.json": json.dumps(manifest, indent=2).encode()}.items()):
            info = zipfile.ZipInfo(n, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 0  # same "made by" byte on every OS, so rebuilds match byte for byte
            z.writestr(info, b)
    return path


def build_package(name: str, spec: dict | None = None, out_dir: Path | str = "packages",
                  extra_files: dict[str, bytes] | None = None) -> Path:
    if spec is None:
        spec = alternative_spec() if name == "04_liquidity_alternative" else default_spec()
    files = BUILDERS[name](copy.deepcopy(spec))
    files.update(extra_files or {})
    return write_zip(name, files, Path(out_dir))


def main(argv: list[str]) -> int:
    out = Path(argv[1]) if len(argv) > 1 else Path(__file__).parent / "packages"
    for name in BUILDERS:
        p = build_package(name, out_dir=out)
        print(f"{p}  sha256={hashlib.sha256(p.read_bytes()).hexdigest()[:16]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
