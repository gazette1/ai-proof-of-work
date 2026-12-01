"""Two controls added after the finance-control review.

1. A periodic review is bound to a loan, not only to a borrower: the debt
   schedule and the facility terms must name the loan on the approved review.
2. Policy DEMO-CF-2: a received partnership distribution is counted only when
   its stated character is one the policy knows as recurring, and only up to
   the prior-year operating distribution amount.
"""
from __future__ import annotations

import uuid
from decimal import Decimal as D

import pytest

import generate_packages as gen
from studio import cashflow, pipeline, review

RECEIPT = {"date": "2025-06-30", "account_alias": "ACCT-1001", "owner_id": "G-01", "counterparty_id": "P-01",
           "event_ref": "DIST-A", "description": "Partnership distribution received", "amount": "40000.00"}


def run(build, store, mutate=None):
    return pipeline.run_periodic_review(build("03_periodic_review", mutate), store, uuid.uuid4().hex)


def rows(r):
    return {x["key"]: x for x in r.draft["content"]["rows"]}


def errors(r):
    return " ".join(r.draft["content"]["blocking_errors"])


def cf(build, mutate=None):
    return pipeline.run_cash_flow(build("02_cash_flow", mutate))[1]


def dist(spec):
    return spec["k1"]["distributions"][0]


# ------------------------------------------------------------- loan binding

def test_canonical_review_is_bound_to_its_loan_and_results_are_unchanged(store):
    r = run(build=lambda name, mutate: pipeline.PACKAGES["periodic-review"], store=store)
    base = r.baseline["content"]
    assert (base["borrower_id"], base["loan_ref"]) == ("B-01", "LOAN-7001")
    assert (r.draft["content"]["borrower_id"], r.draft["content"]["loan_ref"]) == ("B-01", "LOAN-7001")
    assert r.draft["content"]["blocking_errors"] == []
    assert D(rows(r)["dscr"]["draft"]) == D("1.20") and D(rows(r)["debt_service"]["draft"]) == D(600000)
    loan_lines = {(f.doc_type, f.snippet) for f in r.loaded.facts if f.field == "loan_ref"}
    assert loan_lines == {("approved_review", "Loan: LOAN-7001"), ("facility_terms", "Loan: LOAN-7001")}


def test_debt_schedule_for_another_loan_blocks_debt_service_and_dscr(build, store):
    r = run(build, store, lambda s: s["debt"].__setitem__("loan_id", "LOAN-9999"))
    assert rows(r)["debt_service"]["draft"] is None and rows(r)["debt_service"]["status"] == "BLOCKED"
    assert rows(r)["dscr"]["draft"] is None and rows(r)["dscr"]["status"] == "BLOCKED"
    assert D(rows(r)["noi"]["draft"]) == D(720000)          # the operating statement is still this borrower's
    assert "LOAN-9999" in errors(r) and "LOAN-7001" in errors(r)


def test_debt_schedule_mixing_two_loans_blocks_debt_service_and_dscr(build, store):
    r = run(build, store, lambda s: s["debt"].__setitem__("loan_overrides", {"2025-07": "LOAN-7002"}))
    assert rows(r)["debt_service"]["draft"] is None and rows(r)["debt_service"]["status"] == "BLOCKED"
    assert rows(r)["dscr"]["draft"] is None
    assert "LOAN-7002" in errors(r) and "LOAN-7001" in errors(r) and "more than one loan" in errors(r)


def test_facility_terms_for_another_loan_block_the_dscr_row(build, store):
    r = run(build, store, lambda s: s["terms"].__setitem__("loan", "LOAN-8000"))
    assert rows(r)["dscr"]["draft"] is None and rows(r)["dscr"]["status"] == "BLOCKED"
    assert "another loan" in rows(r)["dscr"]["draft_text"]
    assert D(rows(r)["debt_service"]["draft"]) == D(600000)  # the schedule itself is for the right loan
    assert "LOAN-8000" in errors(r) and "LOAN-7001" in errors(r)


def test_approved_review_without_a_loan_line_blocks(build, store):
    r = run(build, store, lambda s: s["prior"].__setitem__("loan", None))
    assert r.baseline["content"]["loan_ref"] is None
    assert "does not identify its loan" in errors(r)
    assert rows(r)["debt_service"]["draft"] is None and rows(r)["dscr"]["draft"] is None


def test_history_stays_keyed_as_before_with_separate_borrower_and_loan_fields(store, sid):
    run1 = pipeline.run_periodic_review(pipeline.PACKAGES["periodic-review"], store, sid)
    base = run1.baseline["content"]
    assert base["loan_id"] == base["borrower_id"] == "B-01"
    assert [v["kind"] for v in store.list_versions(sid, base["loan_id"])] == ["baseline", "review"]
    md = run1.draft["output_md"]
    assert "LOAN-7001" in md and "B-01" in md


def test_mixed_schedule_option_leaves_the_default_schedule_bytes_alone():
    d = gen.default_spec()["debt"]
    plain = gen.debt_csv(d)
    assert plain.count(b"LOAN-7001") == 12 and b"loan_overrides" not in plain
    mixed = gen.debt_csv({**d, "loan_overrides": {"2025-07": "LOAN-7002"}})
    assert mixed.count(b"LOAN-7001") == 11 and mixed.count(b"LOAN-7002") == 1
    assert gen.debt_csv({**d, "loan_overrides": {}}) == plain


# ------------------------------------------------- DEMO-CF-2 recurrence test

def test_canonical_cash_flow_is_unchanged_under_demo_cf_2():
    ld, r = pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"])
    assert cashflow.POLICY_VERSION == "DEMO-CF-2" and r.policy_version == "DEMO-CF-2"
    assert r.status == "COMPLETE" and r.holds == []
    assert (r.gross_inflow, r.available, r.coverage, r.surplus) == (D(220000), D(120000), D("1.50"), D(40000))
    line = r.line("distribution:DIST-A")
    assert line.included == D(40000) and line.status == "OK"
    snippets = {ld.by_id[i].snippet for i in line.recurrence_fact_ids}
    assert snippets == {"Distribution DIST-A character: Operating distribution",
                        "Prior-year operating distributions: $40,000.00"}
    assert set(line.recurrence_fact_ids) <= set(r.supporting_fact_ids)


def test_character_and_history_are_typed_facts_with_evidence():
    ld = pipeline.load(pipeline.PACKAGES["cash-flow"])
    ch = [f for f in ld.facts if f.field == "distribution_character"]
    hist = [f for f in ld.facts if f.field == "prior_year_distributions"]
    assert len(ch) == 1 and len(hist) == 1
    assert ch[0].text == "Operating distribution" and ch[0].attrs["event_ref"] == "DIST-A"
    assert hist[0].unit == "USD" and hist[0].amount == D(40000)
    assert all(f.validation == "valid" and f.page == 1 and f.filename == "partnership_extract.pdf" for f in ch + hist)


@pytest.mark.parametrize("character", ["Return of capital", "Sale or refinancing proceeds"])
def test_nonrecurring_distribution_is_excluded_disclosed_and_coverage_recomputed(build, character):
    # Received but not recurring: 180,000 wages - 35,000 taxes - 65,000 living = 80,000 available.
    # 80,000 / 80,000 debt service = 1.00x, surplus 0. The 40,000 stays visible on its own line.
    r = cf(build, lambda s: dist(s).__setitem__("character", character))
    assert r.status == "COMPLETE" and r.holds == []
    assert (r.gross_inflow, r.available, r.coverage, r.surplus) == (D(180000), D(80000), D("1.00"), D(0))
    line = r.line("distribution:DIST-A")
    assert line.status == "EXCLUDED" and line.included is None and line.observed == D(40000)
    assert character in line.note and "nonrecurring" in line.note.lower()
    assert any(character in x for x in r.disclosures)
    assert "DIST-A" not in cashflow.bridge_text(r)


@pytest.mark.parametrize("character", ["Special distribution", "operating distribution",
                                       "Operating distribution (one-time)", None])
def test_unknown_or_missing_character_holds_coverage_for_an_analyst(build, character):
    r = cf(build, lambda s: dist(s).__setitem__("character", character))
    assert r.status == "HOLD" and r.coverage is None and r.gross_inflow is None
    assert r.provisional_subtotal == D(80000)               # the distribution is not in the subtotal
    line = r.line("distribution:DIST-A")
    assert line.status == "PENDING" and line.included is None
    assert any("analyst" in h.lower() and "DIST-A" in h for h in r.holds)


def test_distribution_above_the_prior_year_level_is_capped(build):
    # 60,000 received this year against 40,000 last year: 40,000 counts, 20,000 is disclosed and excluded.
    # 180,000 + 40,000 = 220,000 inflow; 120,000 available; 120,000 / 80,000 = 1.50x; surplus 40,000.
    def mutate(spec):
        dist(spec)["amount"] = "60000"
        spec["receipts"][0]["amount"] = "60000.00"
    r = cf(build, mutate)
    assert r.status == "COMPLETE"
    assert (r.gross_inflow, r.available, r.coverage, r.surplus) == (D(220000), D(120000), D("1.50"), D(40000))
    line, excess = r.line("distribution:DIST-A"), r.line("distribution:DIST-A:excess")
    assert line.observed == D(60000) and line.included == D(40000)
    assert excess.observed == D(20000) and excess.included is None and excess.status == "EXCLUDED"
    assert "not yet recurring" in excess.note and any("not yet recurring" in x for x in r.disclosures)


def test_lower_prior_year_history_caps_the_canonical_distribution(build):
    # Prior year 25,000: 25,000 of the 40,000 counts. 180,000 + 25,000 = 205,000 inflow;
    # 205,000 - 35,000 - 65,000 = 105,000 available; 105,000 / 80,000 = 1.3125, shown 1.31x; surplus 25,000.
    r = cf(build, lambda s: s["k1"].__setitem__("prior_year_distributions", "25000"))
    assert r.status == "COMPLETE"
    assert (r.gross_inflow, r.available, r.coverage, r.surplus) == (D(205000), D(105000), D("1.31"), D(25000))
    assert r.line("distribution:DIST-A:excess").observed == D(15000)


def test_cap_applies_to_the_total_of_operating_distributions(build):
    # Two operating distributions of 40,000 against a prior year of 40,000: only 40,000 in total counts.
    def mutate(spec):
        spec["k1"]["distributions"].append({"ref": "DIST-B", "date": "2025-11-30", "amount": "40000"})
        spec["receipts"].append({**RECEIPT, "date": "2025-11-30", "event_ref": "DIST-B"})
    r = cf(build, mutate)
    assert r.status == "COMPLETE" and r.gross_inflow == D(220000) and r.coverage == D("1.50")
    assert r.line("distribution:DIST-B").included == D(0)
    assert r.line("distribution:DIST-B:excess").observed == D(40000)


@pytest.mark.parametrize("history", [None, "forty thousand", "-40000"])
def test_missing_or_unreadable_prior_year_line_holds(build, history):
    r = cf(build, lambda s: s["k1"].__setitem__("prior_year_distributions", history))
    assert r.status == "HOLD" and r.coverage is None and r.gross_inflow is None
    assert r.line("distribution:DIST-A").included is None
    assert any("prior-year partnership extract" in h for h in r.holds)


def test_contradictory_duplicate_character_line_holds(build):
    # A second, possibly hidden, character line must not let either the first or the last line win.
    for pair in (["Return of capital", "Operating distribution"], ["Operating distribution", "Return of capital"],
                 ["Operating distribution", "Operating distribution"]):
        r = cf(build, lambda s, pair=pair: dist(s).__setitem__("character", pair))
        assert r.status == "HOLD" and r.coverage is None, pair
        line = r.line("distribution:DIST-A")
        assert line.status == "CONFLICT" and line.included is None
        assert any("more than one character" in h for h in r.holds)


def test_duplicate_prior_year_history_line_holds(build):
    r = cf(build, lambda s: s["k1"].__setitem__("prior_year_distributions", ["40000", "400000"]))
    assert r.status == "HOLD" and r.coverage is None
    assert r.line("distribution:DIST-A").included is None
    assert any("more than one" in h and "prior-year" in h.lower() for h in r.holds)


def test_csv_export_carries_the_rule_and_the_new_citations():
    ld, r = pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"])
    out = cashflow.export_csv(r, ld.facts)
    assert "recurrence_test" in out.splitlines()[0] and "recurrence_citations" in out.splitlines()[0]
    assert "DEMO-CF-2" in out and "DEMO-CF-1" not in out
    assert "Distribution DIST-A character: Operating distribution" in out
    assert "Prior-year operating distributions: $40,000.00" in out


def test_periodic_review_uses_demo_cf_2_and_personal_coverage_is_unchanged(store, sid):
    run1 = pipeline.run_periodic_review(pipeline.PACKAGES["periodic-review"], store, sid)
    c = run1.draft["content"]
    assert review.POLICY_VERSIONS["cash_flow"] == "DEMO-CF-2" and c["policy_versions"]["cash_flow"] == "DEMO-CF-2"
    pc = rows(run1)["personal_coverage"]
    assert pc["draft"] == "1.50" and pc["status"] == "NEWLY TESTED"
    cited = {c["facts"][i]["snippet"] for i in pc["draft_fact_ids"]}
    assert "Distribution DIST-A character: Operating distribution" in cited
    assert "Prior-year operating distributions: $40,000.00" in cited


def test_unknown_character_leaves_review_personal_coverage_unasserted(build, store):
    r = run(build, store, lambda s: dist(s).__setitem__("character", "Special distribution"))
    assert rows(r)["personal_coverage"]["draft"] is None
    assert any(e["exc_id"] == "personal_coverage_incomplete" for e in r.draft["content"]["exceptions"])
