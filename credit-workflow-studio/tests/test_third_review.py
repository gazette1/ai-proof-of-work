"""Defects found by the third independent review (2026-12-01), reproduced before they were fixed."""
from __future__ import annotations

import io
import uuid
from datetime import date
from decimal import Decimal as D

import pytest
from openpyxl import load_workbook

import generate_acquisition as gen
from studio import acq_model, acquisition, lease_ai, pipeline
from studio.acquisition import Assumptions
from test_acquisition import AMEND, LEASE, accepted_terms, build, stated, term
from xl_eval import Workbook


@pytest.fixture(scope="module")
def ld():
    return acquisition.load()


@pytest.fixture(scope="module")
def replay(ld):
    return lease_ai.load_recording(ld.packet)


def raw_terms(replay):
    import json
    return json.loads(lease_ai.RECORDING.read_text(encoding="utf-8"))["output"]["terms"]


# ------------------------------------------------------------ abstraction

def test_not_stated_then_found_for_one_term_is_unresolved_not_a_fallback(ld, replay):
    terms = [t for t in raw_terms(replay) if not (t["filename"] == AMEND and t["field"] == "monthly_base_rent")]
    terms += [term("monthly_base_rent", "", "", status="not_stated"),
              term("monthly_base_rent", "16500.00", "payable in equal monthly installments of $16,500.00")]
    props = lease_ai.check_terms({"terms": terms}, ld.packet, "t")
    both = [p for p in props if p.filename == AMEND and p.field == "monthly_base_rent"]
    assert [p.status for p in both] == ["rejected", "rejected"]
    assert all(p.doc_type == "lease_amendment_prose" for p in both)
    gov = lease_ai.resolve(props, ld.packet)
    assert "monthly_base_rent" in gov.unresolved and "monthly_base_rent" not in gov.facts
    assert lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, "a"), ld.packet)[0] is None


def test_a_material_term_both_documents_omit_needs_the_analyst_to_confirm(ld, replay):
    terms = [dict(t, status="not_stated", value="", quote="") if t["field"] in ("abatement_total", "abatement_months")
             else t for t in raw_terms(replay)]
    gov = lease_ai.resolve(lease_ai.check_terms({"terms": terms}, ld.packet, "t"), ld.packet)
    assert "abatement_total" in gov.unresolved and "Confirm" in gov.unresolved["abatement_total"]["why"]
    events = lease_ai.accept_all(gov, "analyst-1")
    assert lease_ai.apply_decisions(gov, events, ld.packet)[0] is None
    events.append(lease_ai.Decision(field="abatement_total", action="not_stated", reviewer="analyst-1"))
    acc, notes = lease_ai.apply_decisions(gov, events, ld.packet)
    assert not notes and acquisition.run_acquisition(ld, {"100": acc}).abatement == 0
    # or the analyst supplies it
    events[-1] = lease_ai.Decision(field="abatement_total", action="correct", reviewer="analyst-1",
                                   value="49500.00", reason="Section 3 of the amendment.")
    acc, notes = lease_ai.apply_decisions(gov, events, ld.packet)
    assert not notes and acquisition.run_acquisition(ld, {"100": acc}).abatement == D("49500.00")


# -------------------------------------------------------------- identity

def test_a_lease_summary_for_another_tenant_is_not_applied_to_the_suite(tmp_path):
    def mutate(spec):
        spec["leases"][0]["tenant"] = "Unrelated Tenant Co. (fictional)"
    r = stated(tmp_path, mutate)
    assert r.status == "HOLD" and any("Suite 200" in h and "tenant" in h.lower() for h in r.holds)


def test_personal_coverage_is_computed_for_the_guarantor_under_review(build_review, store):
    def mutate(spec):
        spec["prior"]["guarantor"] = "Someone Else (G-02)"
        spec["terms"]["guarantor"] = "Someone Else (G-02)"
    c = pipeline.run_periodic_review(build_review("03_periodic_review", mutate), store, uuid.uuid4().hex).draft["content"]
    row = next(x for x in c["rows"] if x["key"] == "personal_coverage")
    assert row["draft"] is None, "G-01's cash flow must not be attached to a review of G-02"


@pytest.fixture
def build_review(build):
    return build


# --------------------------------------------------------------- finance

def test_a_fee_booked_as_three_entries_in_one_month_is_still_one_month(tmp_path):
    def mutate(spec):
        spec["t12"]["single"] = [("2025-08", "other_income", "Lease termination fee (former Suite 600 tenant)", "15000.00")] * 3
    ld = build(tmp_path, mutate)
    acc, _ = accepted_terms(lease_ai.load_recording(acquisition.load().packet))
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.status == "COMPLETE" and r.normalized_noi == D("731703.90")
    assert any(s.key == "one_time" and s.amount == D("-45000.00") for s in r.bridge)
    wb = Workbook(acq_model.build_workbook(r, ld))
    assert wb.find("Bridge", "Check") == pytest.approx(0.0, abs=1e-6)
    assert wb.find("Bridge", "Underwritten NOI") == pytest.approx(731703.90)


def test_a_loan_that_matures_inside_the_hold_is_held(tmp_path):
    r = stated(tmp_path, lambda s: s["term_sheet"].__setitem__("term_months", "36"))
    assert r.status == "HOLD" and any("matures" in h for h in r.holds)
    assert r.underwritten is None and r.returns_at_ask is None


@pytest.mark.parametrize("key,value", [("rate", "0.00%"), ("min_dscr", "0.00x"), ("min_debt_yield", "0.00%"),
                                       ("max_ltv", "0.00%"), ("amort_months", "0")])
def test_unusable_term_sheet_values_hold_instead_of_dividing_by_zero(tmp_path, key, value):
    r = stated(tmp_path, lambda s: s["term_sheet"].__setitem__(key, value))
    assert r.status == "HOLD" and r.as_marketed is None and any("term sheet" in h.lower() for h in r.holds)


def test_tenant_stress_keeps_the_binding_management_fee(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"].append(("expense", "Management fee", "3000.00"))
        spec["om"]["in_place_noi"] = "822000"
    ld = build(tmp_path, mutate)
    acc, _ = accepted_terms(lease_ai.load_recording(acquisition.load().packet))
    r = acquisition.run_acquisition(ld, {"100": acc})
    z, a = r.stress, r.assumptions
    y = r.returns_at_ask.years[z["year"] - 1]
    naive = (y["ncf"] - (y["suite_rent"]["100"] + y["recoveries"] * 24000 / 90000)
             * (1 - float(a.vacancy_pct)) * (1 - float(a.mgmt_fee_pct))) / y["debt_service"]
    assert z["stressed_dscr"] < naive - 0.005          # the fee does not shrink when the fee is the T-12 amount


def test_free_rent_that_falls_before_closing_is_not_deducted_after_it(ld, replay):
    acc, _ = accepted_terms(replay)
    r = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(year1_start=date(2026, 3, 1)))
    assert r.abatement == D("16500.00")                 # only March 2026 of the three abated months is after closing
    assert r.returns_at_ask.years[0]["abatement"] == 16500.0
    assert any("before" in f and "abat" in f for f in r.flags)
    late = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(year1_start=date(2027, 1, 1)))
    assert late.abatement == 0


def test_rent_entered_for_a_vacant_suite_reaches_the_cash_flow(ld, replay):
    acc, _ = accepted_terms(replay)
    r = acquisition.run_acquisition(ld, {"100": acc})
    wb = load_workbook(io.BytesIO(acq_model.build_workbook(r, ld)))
    row = next(c.row for c in wb["RentRoll"]["A"] if str(c.value) == "600")
    wb["RentRoll"][f"E{row}"] = 5000.0
    buf = io.BytesIO()
    wb.save(buf)
    w = Workbook(buf.getvalue())
    assert w.find("CashFlow", "Base rent (governing leases)") == pytest.approx(819000.0 + 60000.0)
    assert w.find("Bridge", "Check") == pytest.approx(0.0, abs=1e-6)
