"""Fixture generator for the acquisition demo: packages/05_acquisition.zip.

A small-bay industrial acquisition package: offering memorandum summary, rent
roll, monthly T-12, four leases with a basic-provisions page, one prose lease
with a prose amendment, and a financing term sheet. Every party, property and
amount is invented. The application never imports this file.

The package holds one planted disagreement that matters and one that is a
housekeeping item:
  - Suite 100's amendment (dated after the offering memorandum) cuts the rent,
    grants three months of free rent and adds a tenant termination option. The
    rent roll carries the new expiration date and the old rent.
  - Suite 400's rent roll expiration is two years later than its lease.
The manifest holds hashes only. No calculated answer is stored in the package.
"""
from __future__ import annotations

import copy
import sys
import textwrap
from decimal import Decimal
from pathlib import Path

from generate_packages import csv_bytes, money, pdf, write_zip

PROPERTY = "Calder Park Industrial (fictional)"
SELLER = "Calder Park Owner LLC (fictional)"
T12_MONTHS = ["2024-12"] + [f"2025-{m:02d}" for m in range(1, 12)]


def default_spec() -> dict:
    """Canonical facts. Set a document key to None to omit that document."""
    return {
        "om": {
            "dated": "2025-10-20",
            "property": PROPERTY,
            "rentable_sf": "96,000",
            "occupancy": "93.75%",
            "asking_price": "13200000",
            "in_place_noi": "858000",
            "cap_rate": "6.50%",
            "noi_basis": "In-place NOI reflects trailing-12-month operations as reported by the seller.",
            "suite_100_note": "Suite 100 has renewed through 2030.",
        },
        "rent_roll": {
            "as_of": "2025-12-01",
            "rows": [
                # suite, tenant, sf, lease_start, lease_end, annual psf, monthly base rent, recovery
                ("100", "Northgate Fastener Supply (fictional)", "24000", "2021-03-01", "2030-12-31", "9.00", "18000.00", "NNN"),
                ("200", "Bellweather Packaging Co. (fictional)", "18000", "2022-06-01", "2029-05-31", "9.50", "14250.00", "NNN"),
                ("300", "Orrin Tool and Die (fictional)", "20000", "2020-09-01", "2028-08-31", "9.00", "15000.00", "NNN"),
                ("400", "Halden Courier Depot (fictional)", "16000", "2022-07-01", "2029-06-30", "9.75", "13000.00", "NNN"),
                ("500", "Pryce Electrical Wholesale (fictional)", "12000", "2023-01-01", "2030-12-31", "9.50", "9500.00", "NNN"),
                ("600", "VACANT", "6000", "", "", "", "0.00", ""),
            ],
        },
        "t12": {
            "months": list(T12_MONTHS),
            "lines": [
                # category, line item, monthly amount
                ("base_rent", "Base rent", "69750.00"),
                ("recoveries", "Expense recoveries", "21000.00"),
                ("expense", "Property taxes", "11000.00"),
                ("expense", "Insurance", "3000.00"),
                ("expense", "Repairs and maintenance", "4500.00"),
                ("expense", "Utilities", "2000.00"),
                ("expense", "Common area and landscaping", "2500.00"),
            ],
            # one-off rows: month, category, line item, amount
            "single": [("2025-08", "other_income", "Lease termination fee (former Suite 600 tenant)", "45000.00")],
        },
        "leases": [
            {"file": "lease_suite_200.pdf", "suite": "200", "tenant": "Bellweather Packaging Co. (fictional)",
             "sf": "18,000", "commencement": "2022-06-01", "expiration": "2029-05-31", "psf": "9.50",
             "monthly": "14250", "recovery": "NNN", "termination": "None"},
            {"file": "lease_suite_300.pdf", "suite": "300", "tenant": "Orrin Tool and Die (fictional)",
             "sf": "20,000", "commencement": "2020-09-01", "expiration": "2028-08-31", "psf": "9.00",
             "monthly": "15000", "recovery": "NNN", "termination": "None"},
            {"file": "lease_suite_400.pdf", "suite": "400", "tenant": "Halden Courier Depot (fictional)",
             "sf": "16,000", "commencement": "2022-07-01", "expiration": "2027-06-30", "psf": "9.75",
             "monthly": "13000", "recovery": "NNN", "termination": "None"},
            {"file": "lease_suite_500.pdf", "suite": "500", "tenant": "Pryce Electrical Wholesale (fictional)",
             "sf": "12,000", "commencement": "2023-01-01", "expiration": "2030-12-31", "psf": "9.50",
             "monthly": "9500", "recovery": "NNN", "termination": "None"},
        ],
        "lease_100": {
            "tenant": "Northgate Fastener Supply (fictional)",
            "dated": "February 3, 2021",
            "sf": "24,000",
            "commencement": "March 1, 2021",
            "expiration": "February 28, 2026",
            "psf": "$9.00",
            "monthly": "$18,000.00",
            "share": "25.00%",
        },
        "amendment_100": {
            "dated": "November 14, 2025",
            "effective": "January 1, 2026",
            "expiration": "December 31, 2030",
            "psf": "$8.25",
            "monthly": "$16,500.00",
            "abated_months": "January 2026, February 2026 and March 2026",
            "abated_total": "$49,500.00",
            "termination_date": "December 31, 2027",
            "termination_notice": "six (6) months",
            "termination_fee": "three (3) months of the Base Rent then in effect",
        },
        "term_sheet": {
            "dated": "2025-12-05",
            "max_ltv": "65.00%",
            "min_dscr": "1.25x",
            "min_debt_yield": "9.00%",
            "rate": "6.50%",
            "amort_months": "360",
            "term_months": "60",
            "origination_fee": "1.00%",
            "reserve_psf": "0.15",
        },
    }


# ---------------------------------------------------------------- rendering

def wrap(paragraphs: list[str], width: int = 92) -> list[str]:
    """Wrap prose to PDF lines. A blank string is a paragraph break."""
    out: list[str] = []
    for p in paragraphs:
        out += textwrap.wrap(p, width) if p else [""]
        out.append("")
    return out


def om_pdf(o: dict) -> bytes:
    return pdf("OFFERING MEMORANDUM SUMMARY", [
        f"Property: {o['property']}",
        f"Seller: {SELLER}",
        f"Memorandum date: {o['dated']}",
        "Property type: Multi-tenant small-bay industrial, six suites",
        f"Rentable area: {o['rentable_sf']} SF",
        f"Occupancy: {o['occupancy']}",
        "",
        f"Asking price: {money(o['asking_price'])}",
        f"In-place NOI: {money(o['in_place_noi'])}",
        f"Stated cap rate: {o['cap_rate']}",
        f"NOI basis: {o['noi_basis']}",
        f"Suite 100 note: {o['suite_100_note']}",
        "",
        "Prepared by the seller's broker. Figures are the seller's and are not verified.",
    ])


def rent_roll_csv(r: dict) -> bytes:
    return csv_bytes(
        ["as_of", "suite", "tenant", "sf", "lease_start", "lease_end", "annual_base_rent_psf",
         "monthly_base_rent", "recovery_type"],
        [[r["as_of"], *row] for row in r["rows"]],
    )


def t12_csv(t: dict) -> bytes:
    rows = [[m, cat, item, amt] for m in t["months"] for cat, item, amt in t["lines"]]
    rows += [[m, cat, item, amt] for m, cat, item, amt in t.get("single", [])]
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    return csv_bytes(["month", "category", "line_item", "amount"], rows)


def lease_pdf(x: dict) -> bytes:
    return pdf("BASIC LEASE PROVISIONS", [
        f"Landlord: {SELLER}",
        f"Tenant: {x['tenant']}",
        f"Premises: Suite {x['suite']}, {PROPERTY}",
        f"Suite: {x['suite']}",
        f"Rentable area: {x['sf']} SF",
        "",
        f"Commencement date: {x['commencement']}",
        f"Expiration date: {x['expiration']}",
        f"Annual base rent per SF: {money(x['psf'])}",
        f"Monthly base rent: {money(x['monthly'])}",
        f"Expense recovery: {x['recovery']}",
        f"Tenant termination right: {x['termination']}",
        "",
        "Summary page of the executed lease. The lease body follows in the original and is omitted here.",
    ])


def lease_100_pdf(x: dict) -> bytes:
    """A lease written as prose, with no basic-provisions page. The rules parser
    does not read it."""
    return pdf("INDUSTRIAL LEASE AGREEMENT", wrap([
        f"THIS INDUSTRIAL LEASE AGREEMENT (this \"Lease\") is made as of {x['dated']} between {SELLER}, as "
        f"landlord (\"Landlord\"), and {x['tenant']}, as tenant (\"Tenant\").",
        f"1. PREMISES. Landlord leases to Tenant, and Tenant leases from Landlord, the space known as Suite 100 "
        f"in {PROPERTY}, containing approximately {x['sf']} rentable square feet (the \"Premises\").",
        f"2. TERM. The term of this Lease shall commence on {x['commencement']} (the \"Commencement Date\") and, "
        f"unless sooner terminated as provided herein, shall expire on {x['expiration']} (the \"Expiration Date\").",
        f"3. BASE RENT. Tenant shall pay base rent at the rate of {x['psf']} per rentable square foot of the "
        f"Premises per annum, payable in advance in equal monthly installments of {x['monthly']} on the first "
        "day of each calendar month (\"Base Rent\"), without notice, demand, abatement or setoff.",
        f"4. OPERATING EXPENSES. This is a triple net lease. In addition to Base Rent, Tenant shall pay "
        f"Tenant's proportionate share, agreed to be {x['share']}, of all real estate taxes, insurance premiums "
        "and common area maintenance costs incurred by Landlord with respect to the property.",
        "5. NO EARLY TERMINATION. Tenant shall have no right to terminate this Lease prior to the Expiration "
        "Date, except as expressly provided in the casualty and condemnation provisions of this Lease.",
        "6. SECURITY DEPOSIT. Tenant shall deposit with Landlord a security deposit in the amount set forth in "
        "a separate letter agreement between Landlord and Tenant of even date herewith.",
        "7. ENTIRE AGREEMENT. This Lease constitutes the entire agreement between the parties with respect to "
        "the Premises and may be amended only by a written instrument signed by both parties.",
        "EXECUTED as of the date first written above by Landlord and Tenant.",
    ]))


def amendment_100_pdf(a: dict, tenant: str) -> bytes:
    return pdf("FIRST AMENDMENT TO LEASE", wrap([
        f"THIS FIRST AMENDMENT TO LEASE (this \"Amendment\") is made as of {a['dated']} between {SELLER} "
        f"(\"Landlord\") and {tenant} (\"Tenant\"), and amends the Industrial Lease Agreement between them for "
        f"Suite 100 in {PROPERTY} (the \"Lease\").",
        f"1. EXTENSION OF TERM. The term of the Lease is extended so that the Expiration Date shall be "
        f"{a['expiration']}.",
        f"2. BASE RENT. Commencing on {a['effective']} (the \"Effective Date\") and continuing through the "
        f"Expiration Date as extended, Base Rent shall be {a['psf']} per rentable square foot of the Premises per "
        f"annum, payable in equal monthly installments of {a['monthly']}. Section 3 of the Lease is amended "
        "accordingly.",
        f"3. RENT ABATEMENT. Provided Tenant is not in default, Base Rent shall be abated in full for the months "
        f"of {a['abated_months']} (the \"Abated Rent\"), for a total abatement of {a['abated_total']}. Tenant "
        "shall continue to pay its proportionate share of operating expenses during the abatement period.",
        f"4. TENANT TERMINATION OPTION. Notwithstanding Section 5 of the Lease, Tenant shall have a one-time "
        f"right to terminate the Lease effective {a['termination_date']} by giving Landlord not less than "
        f"{a['termination_notice']} prior written notice and paying a termination fee equal to "
        f"{a['termination_fee']}.",
        "5. CONFLICT. In the event of any conflict between the terms of the Lease and the terms of this "
        "Amendment, the terms of this Amendment shall control. Except as amended hereby, the Lease remains in "
        "full force and effect.",
        "EXECUTED as of the date first written above by Landlord and Tenant.",
    ]))


def term_sheet_pdf(t: dict) -> bytes:
    return pdf("FINANCING TERM SHEET", [
        "Lender: Demo Lender (fictional)",
        f"Property: {PROPERTY}",
        f"Term sheet date: {t['dated']}",
        "Loan purpose: Acquisition financing, first mortgage",
        "",
        f"Maximum loan to purchase price: {t['max_ltv']}",
        f"Minimum DSCR: {t['min_dscr']}",
        f"Minimum debt yield: {t['min_debt_yield']}",
        "DSCR basis: Underwritten net cash flow after replacement reserves.",
        "Debt yield basis: Underwritten net operating income.",
        "",
        f"Interest rate: {t['rate']}",
        f"Amortization months: {t['amort_months']}",
        f"Loan term months: {t['term_months']}",
        f"Origination fee: {t['origination_fee']}",
        f"Replacement reserve per SF per year: {money(t['reserve_psf'])}",
        "",
        "Indicative terms only. Not a commitment to lend.",
    ])


def acquisition_files(spec: dict) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    if spec.get("om"):
        files["offering_memorandum_summary.pdf"] = om_pdf(spec["om"])
    if spec.get("rent_roll"):
        files["rent_roll.csv"] = rent_roll_csv(spec["rent_roll"])
    if spec.get("t12"):
        files["t12_monthly.csv"] = t12_csv(spec["t12"])
    for x in spec.get("leases") or []:
        files[x["file"]] = lease_pdf(x)
    if spec.get("lease_100"):
        files["lease_suite_100.pdf"] = lease_100_pdf(spec["lease_100"])
        if spec.get("amendment_100"):
            files["lease_suite_100_first_amendment.pdf"] = amendment_100_pdf(
                spec["amendment_100"], spec["lease_100"]["tenant"])
    if spec.get("term_sheet"):
        files["financing_term_sheet.pdf"] = term_sheet_pdf(spec["term_sheet"])
    return files


def build_package(spec: dict | None = None, out_dir: Path | str = "packages",
                  extra_files: dict[str, bytes] | None = None, name: str = "05_acquisition") -> Path:
    files = acquisition_files(copy.deepcopy(spec or default_spec()))
    files.update(extra_files or {})
    return write_zip(name, files, Path(out_dir))


def main(argv: list[str]) -> int:
    out = Path(argv[1]) if len(argv) > 1 else Path(__file__).parent / "packages"
    print(build_package(out_dir=out))
    return 0


if __name__ == "__main__":
    # Decimal is imported for callers that mutate the spec with computed amounts.
    _ = Decimal
    raise SystemExit(main(sys.argv))
