"""Walk each demo in a real browser against a running app and save screenshots.

Dev tool only (needs playwright and a local Chrome). Start the app first:
    streamlit run app.py
    python scripts/capture_screenshots.py [base_url]
Each step asserts on visible text, so this doubles as a UI walkthrough check.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

from playwright.sync_api import Page, expect, sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8501"
OUT = Path(__file__).resolve().parent.parent / "docs" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)
timings: dict[str, float] = {}


def shot(page: Page, name: str, full: bool = True) -> None:
    # Streamlit scrolls an inner container, so a tall viewport stands in for full-page capture.
    if full:
        page.set_viewport_size({"width": 1500, "height": 2500})
    page.wait_for_timeout(900)
    page.screenshot(path=str(OUT / f"{name}.png"))
    if full:
        page.set_viewport_size({"width": 1500, "height": 950})
    print(f"saved {name}.png")


def see(page: Page, text: str) -> None:
    expect(page.get_by_text(text, exact=False).first).to_be_visible(timeout=20000)


def close_dialog(page: Page) -> None:
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("button", name="Close").click()
    expect(dialog).to_be_hidden(timeout=10000)


def main() -> None:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1500, "height": 950})

        # landing
        page.goto(BASE)
        see(page, "Can the guarantor actually access the reported funds?")
        see(page, "What changed since the approved credit review?")
        see(page, "Is the asking price supported by the leases and the operating statement?")
        shot(page, "00_landing")

        # liquidity: deep link -> run -> total -> trustee note -> record action -> alternative
        t = time.perf_counter()
        page.goto(f"{BASE}/?demo=liquidity")
        page.get_by_role("button", name="Run review").click()
        see(page, "VERIFICATION REQUIRED")
        timings["liquidity: deep link to first result"] = time.perf_counter() - t
        see(page, "$320,000")
        shot(page, "01_liquidity_result")
        page.get_by_role("button", name="Open the balances behind $830,000").click()
        see(page, "2 supporting records")
        close_dialog(page)
        page.get_by_role("button", name="Account note").nth(1).click()
        see(page, "Account note: Distributions require trustee approval.")
        shot(page, "02_liquidity_trustee_note_evidence", full=False)
        close_dialog(page)
        page.get_by_role("button", name="Record action").click()
        see(page, "Requested proof; no additional documentation provided.")
        page.goto(f"{BASE}/?demo=liquidity&scenario=alternative&run=1")
        see(page, "COUNTERFACTUAL SCENARIO")
        see(page, "THRESHOLD SUPPORTED BY DOCUMENTATION")
        see(page, "$380,000")
        shot(page, "03_liquidity_alternative")

        # cash flow: run -> K-1 allocation -> distribution + receipt -> coverage -> hold scenario
        t = time.perf_counter()
        page.goto(f"{BASE}/?demo=cash-flow")
        page.get_by_role("button", name="Run review").click()
        see(page, "1.50x")
        timings["cash flow: deep link to first result"] = time.perf_counter() - t
        page.get_by_text("Ordinary partnership income (taxable allocation)", exact=False).last.click()
        see(page, "neither is a cash receipt")
        page.get_by_text("Cash distribution, DIST-A: $40,000", exact=False).last.click()
        see(page, "enters the bridge once")
        shot(page, "04_cash_flow_result")
        page.get_by_role("button", name="cash_activity.csv, row 1").click()
        see(page, "Record 1 is the cited row")
        shot(page, "05_cash_flow_receipt_evidence", full=False)
        close_dialog(page)
        page.goto(f"{BASE}/?demo=cash-flow&scenario=no-receipt&run=1")
        see(page, "STATUS: HOLD")
        see(page, "SUPPRESSED")
        shot(page, "06_cash_flow_hold")

        # periodic review: run -> compare -> sources -> follow-ups -> approve -> reopen versions
        t = time.perf_counter()
        page.goto(f"{BASE}/?demo=periodic-review")
        page.get_by_role("button", name="Run review").click()
        page.get_by_role("button", name="Compare with prior").click()
        see(page, "$720,000 / $600,000 = 1.20x")
        timings["periodic review: deep link to comparison"] = time.perf_counter() - t
        see(page, "NEWLY TESTED")
        shot(page, "07_periodic_compare")
        page.get_by_role("button", name="Open prior").nth(2).click()
        see(page, "Property DSCR: 1.30x")
        shot(page, "08_periodic_prior_source_1_30x", full=False)
        close_dialog(page)
        page.get_by_role("button", name="Open draft").nth(2).click()
        see(page, "supporting records")
        shot(page, "09_periodic_draft_source_1_20x", full=False)
        close_dialog(page)
        # approval is refused until follow-ups exist
        page.get_by_role("button", name="Approve review documenting open exceptions").click()
        see(page, "NOT APPROVED")
        for i, text in enumerate(["Request leasing update and re-test at next quarter.",
                                  "Request trustee authorization for ACCT-2002."]):
            page.get_by_text("I acknowledge this exception").nth(i).click()
            page.get_by_label("Follow-up").nth(i).fill(text)
            page.get_by_role("button", name="Record acknowledgment and follow-up").nth(i).click()
            see(page, text)
        page.get_by_role("button", name="Approve review documenting open exceptions").click()
        see(page, "Exceptions remain OPEN: 2")
        shot(page, "10_periodic_approved")
        page.get_by_role("tab").nth(0).click()
        see(page, "Approved credit review, FY2024 (imported baseline)")
        shot(page, "11_periodic_reopen_2024_version", full=False)
        page.get_by_role("tab").nth(1).click()
        see(page, "APPROVED REVIEW DOCUMENTING OPEN EXCEPTIONS")

        # reset gives a fresh session
        page.get_by_role("button", name="Reset my session").click()
        see(page, "Press Run review.")
        page.get_by_role("button", name="Run review").click()
        see(page, "Press Compare with prior.")
        page.get_by_role("button", name="Compare with prior").click()
        expect(page.get_by_role("button", name="Approve review documenting open exceptions")).to_be_visible(timeout=20000)

        # acquisition: held until the lease is reviewed -> amendment evidence -> accept -> decision -> correction
        t = time.perf_counter()
        page.goto(f"{BASE}/?demo=acquisition")
        page.get_by_role("button", name="Run review").click()
        see(page, "STATUS: HOLD")
        see(page, "CACHED REPLAY of a live model run")
        timings["acquisition: deep link to first result"] = time.perf_counter() - t
        see(page, "NOT ABSTRACTED")
        shot(page, "12_acquisition_hold", full=False)
        page.get_by_role("button", name="Amendment", exact=True).nth(2).click()      # monthly base rent
        see(page, "payable in equal monthly installments of $16,500.00")
        shot(page, "13_acquisition_amendment_evidence", full=False)
        close_dialog(page)
        page.get_by_role("button", name="Accept every term that passed the citation checks").click()
        see(page, "Recommendation for committee: REPRICE")
        see(page, "$731,704")
        see(page, "$11,256,983")
        see(page, "TENANT STRESS")
        see(page, "model, analyst reviewed (analyst-1)")
        page.get_by_text("1. Decision summary").scroll_into_view_if_needed()
        shot(page, "14_acquisition_decision")
        page.get_by_text("5. Loan sizing at the asking price").scroll_into_view_if_needed()
        shot(page, "16_acquisition_loan", full=False)
        page.get_by_text("6. Returns, sensitivity and tenant stress").scroll_into_view_if_needed()
        shot(page, "17_acquisition_returns", full=False)
        # an attributed correction reruns the numbers
        page.get_by_text("Review each governing term: accept or correct").click()
        page.get_by_role("combobox", name="Term").click()
        page.get_by_role("option", name="Monthly base rent").click()
        page.get_by_label("Corrected value (dates YYYY-MM-DD, amounts as plain numbers)").fill("17000.00")
        page.get_by_label("Reason").fill("Estoppel dated 2025-12-10 states 17,000.")
        page.get_by_role("button", name="Record correction").click()
        see(page, "$737,349")
        page.get_by_text("1. Decision summary").scroll_into_view_if_needed()
        shot(page, "15_acquisition_after_correction", full=False)
        page.goto(f"{BASE}/?demo=acquisition&run=1&accept=1")
        see(page, "Recommendation for committee: REPRICE")
        see(page, "Download the Excel model")
        browser.close()
    for k, v in timings.items():
        print(f"{k}: {v:.1f}s")
    print("walkthrough OK")


if __name__ == "__main__":
    main()
