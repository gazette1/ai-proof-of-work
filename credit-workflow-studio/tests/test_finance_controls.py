"""Finance-control regressions from an independent review of the first release.

Each test states a control a credit reviewer would expect: a covenant is tested
on the unrounded ratio, current documents belong to the borrower under review,
a reporting year is twelve complete months, and an authorization qualifies
funds only when its operative wording and signer are the ones the policy knows.
"""
from __future__ import annotations

import uuid
from decimal import Decimal as D
from pathlib import Path

import pytest

from studio import pipeline
from studio.liquidity import PARTIAL, REVIEW

ROOT = Path(__file__).resolve().parent.parent


def run(build, store, mutate=None):
    return pipeline.run_periodic_review(build("03_periodic_review", mutate), store, uuid.uuid4().hex)


def rows(r):
    return {x["key"]: x for x in r.draft["content"]["rows"]}


def content(r):
    return r.draft["content"]


def base_rent(amount):
    def mutate(spec):
        spec["opstmt"]["lines"][0] = ("income", "Base rent", amount)
    return mutate


# ------------------------------------------------- covenant test and rounding

def test_dscr_just_under_the_minimum_is_an_exception_not_rounded_up(build, store):
    # NOI 749,400 / debt service 600,000 = 1.249, which rounds half-up to the 1.25 minimum.
    r = run(build, store, base_rent("1179400.00"))
    dscr = rows(r)["dscr"]
    assert D(dscr["draft"]) == D("1.24")
    assert "EXCEPTION" in dscr["status"]
    exc = [e for e in content(r)["exceptions"] if e["exc_id"] == "dscr_below_minimum"]
    assert len(exc) == 1 and "1.2490" in exc[0]["detail"] and "1.24x" in exc[0]["detail"]
    assert "1.25x is below the 1.25x" not in " ".join(content(r)["narrative"])


def test_dscr_exactly_at_the_minimum_is_not_an_exception(build, store):
    r = run(build, store, base_rent("1180000.00"))      # NOI 750,000 / 600,000 = 1.25
    assert D(rows(r)["dscr"]["draft"]) == D("1.25")
    assert not [e for e in content(r)["exceptions"] if e["exc_id"] == "dscr_below_minimum"]


def test_displayed_ratios_are_never_rounded_up():
    from studio.evidence import divide
    assert divide(D(749400), D(600000)) == D("1.24")
    assert divide(D(1999), D(1000)) == D("1.99")
    assert divide(D(720000), D(600000)) == D("1.20")


# ------------------------------------------------------- borrower binding

def test_another_borrowers_statements_cannot_be_reviewed_under_this_loan(build, store):
    def mutate(spec):                       # operating statement and schedule agree with each other, not the loan
        spec["opstmt"]["obligor_id"] = "B-02"
        spec["debt"]["obligor_id"] = "B-02"
    r = run(build, store, mutate)
    assert rows(r)["noi"]["draft"] is None and rows(r)["noi"]["status"] == "BLOCKED"
    assert rows(r)["debt_service"]["draft"] is None and rows(r)["dscr"]["draft"] is None
    errors = " ".join(content(r)["blocking_errors"])
    assert "B-02" in errors and "B-01" in errors


def test_facility_terms_for_another_borrower_block_the_review(build, store):
    r = run(build, store, lambda s: s["terms"].__setitem__("borrower", "Other Borrower LLC (B-09)"))
    assert rows(r)["dscr"]["draft"] is None
    assert any("B-09" in e for e in content(r)["blocking_errors"])


# ------------------------------------------------------- reporting period

@pytest.mark.parametrize("start,end", [("2025-01-31", "2025-12-01"), ("2025-01-01", "2025-12-30"),
                                       ("2025-01-02", "2025-12-31")])
def test_twelve_touched_months_are_not_a_full_year(build, store, start, end):
    def mutate(spec):
        spec["opstmt"]["period_start"], spec["opstmt"]["period_end"] = start, end
    r = run(build, store, mutate)
    assert rows(r)["dscr"]["draft"] is None and rows(r)["dscr"]["status"] == "BLOCKED"
    assert any("complete" in e for e in content(r)["blocking_errors"])


def test_a_trailing_twelve_months_off_the_calendar_year_is_still_accepted(build, store):
    def mutate(spec):
        spec["opstmt"]["period_start"], spec["opstmt"]["period_end"] = "2025-03-01", "2026-02-28"
        spec["debt"]["months"] = [f"2025-{m:02d}" for m in range(3, 13)] + ["2026-01", "2026-02"]
    r = run(build, store, mutate)
    assert D(rows(r)["dscr"]["draft"]) == D("1.20")


# ----------------------------------------------------- trustee authorization

def auth(**kw):
    base = {"alias": "ACCT-2002", "amount": "380000", "date": "2025-12-15", "valid_through": "2026-03-31"}
    return lambda spec: spec.__setitem__("authorizations", [{**base, **kw}])


def trust_row(build, **kw):
    _, res = pipeline.run_liquidity(build("04_liquidity_alternative", auth(**kw)))
    return res, next(r for r in res.rows if r.alias == "ACCT-2002")


def test_canonical_authorization_cites_its_operative_text_and_trustee(build):
    ld, res = pipeline.run_liquidity(build("04_liquidity_alternative"))
    trust = next(r for r in res.rows if r.alias == "ACCT-2002")
    assert trust.disposition == PARTIAL and trust.documented == D(380000)
    assert "authorizes distribution on demand" in ld.by_id[trust.evidence["Authorization text"]].snippet
    assert "Ada Renwick" in ld.by_id[trust.evidence["Authorization trustee"]].snippet


@pytest.mark.parametrize("text", [
    "Trustee declines to authorize any distribution at this time.",
    "Trustee authorizes distribution on demand up to the authorized amount. Subject to co-trustee consent.",
    "Trustee may consider a distribution request after the 2026 annual meeting.",
    "",
])
def test_authorization_wording_the_policy_does_not_know_qualifies_nothing(build, text):
    res, trust = trust_row(build, text=text)
    assert trust.disposition == REVIEW and trust.documented == 0
    assert res.documented_total == D(180000) and res.shortfall == D(320000)


def test_authorization_signed_by_someone_other_than_the_account_trustee_qualifies_nothing(build):
    res, trust = trust_row(build, trustee="Marlow Pike, Advisor")
    assert trust.disposition == REVIEW and trust.documented == 0
    assert "trustee" in " ".join(trust.reasons).lower()
    assert res.documented_total == D(180000)


# ------------------------------------------------------------ stated claims

def test_cash_flow_demo_does_not_claim_the_cash_is_recurring():
    for name in ("app.py", "PORTFOLIO.md", "studio/cashflow.py"):
        assert "recurring cash" not in (ROOT / name).read_text(encoding="utf-8").lower(), name
