"""Defects found by the second independent review (2026-12-01), each reproduced here
before it was fixed. The review recomputed the canonical case and found it correct;
every defect below appears when an ordinary input changes, or when the model's
output is incomplete or misfiled."""
from __future__ import annotations

import io
import sqlite3
import sys
import uuid
from decimal import Decimal as D
from pathlib import Path

import pytest
from openpyxl import Workbook as XlWorkbook, load_workbook

import generate_acquisition as gen
from studio import acq_model, acquisition, lease_ai, pipeline
from test_acquisition import AMEND, LEASE, accepted_terms, build, stated, term
from xl_eval import Workbook

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))


@pytest.fixture(scope="module")
def ld():
    return acquisition.load()


@pytest.fixture(scope="module")
def replay(ld):
    return lease_ai.load_recording(ld.packet)


@pytest.fixture(scope="module")
def res(ld, replay):
    return acquisition.run_acquisition(ld, {"100": accepted_terms(replay)[0]})


# ------------------------------------------------ one set of numbers, three places

def test_management_fee_already_in_the_t12_carries_into_projection_and_workbook(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"].append(("expense", "Management fee", "3000.00"))     # 36,000 a year
        spec["om"]["in_place_noi"] = "822000"
    ld = build(tmp_path, mutate)
    acc, _ = accepted_terms(lease_ai.load_recording(acquisition.load().packet))
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.status == "COMPLETE" and r.normalized_noi == D("726870.00")
    x = r.returns_at_ask
    assert x.years[0]["noi"] == pytest.approx(float(r.normalized_noi))
    assert x.loan == pytest.approx(float(r.underwritten.loan), abs=0.01)
    wb = Workbook(acq_model.build_workbook(r, ld))
    assert wb.find("Bridge", "Check") == pytest.approx(0.0, abs=1e-6)
    assert wb.find("Debt", "Loan (the lowest") == pytest.approx(float(r.underwritten.loan), abs=0.01)
    assert wb.find("Returns", "Levered IRR") == pytest.approx(x.levered_irr, abs=1e-9)


def test_t12_rent_that_differs_from_the_rent_roll_is_a_bridge_step_not_a_crash(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"][0] = ("base_rent", "Base rent", "70750.00")       # collected 849,000; roll says 837,000
        spec["om"]["in_place_noi"] = "870000"
    r = stated(tmp_path, mutate)
    assert r.status == "COMPLETE"
    step = next(s for s in r.bridge if s.key == "t12_to_rent_roll")
    assert step.amount == D("-12000.00")
    assert r.om_noi + sum(s.amount for s in r.bridge) == r.normalized_noi == D("731703.90")


def test_seller_noi_that_is_not_the_t12_total_is_shown_as_an_unexplained_step(tmp_path):
    r = stated(tmp_path, lambda s: s["om"].__setitem__("in_place_noi", "900000"))
    assert r.status == "COMPLETE"
    step = next(s for s in r.bridge if s.key == "om_vs_t12")
    assert step.amount == D("-42000.00") and "not explained" in step.reason
    assert r.om_noi + sum(s.amount for s in r.bridge) == r.normalized_noi
    assert any("Seller NOI" in f and "T-12" in f for f in r.flags)


def test_contract_rent_is_flat_until_the_lease_expires(res):
    y = res.returns_at_ask.years
    assert y[0]["base_rent"] == pytest.approx(819000.0)
    # 2027: only Suite 400 expires (June 30). Six months at 156,000, six at 156,000 x 1.03.
    assert y[1]["base_rent"] == pytest.approx(819000.0 + 78000.0 * 0.03)
    # Suite 100 stays at the amended 198,000 through 2030, as the amendment says.
    assert all(v["suite_rent"]["100"] == pytest.approx(198000.0) for v in y)


def test_additional_equity_nets_the_smaller_origination_fee(res):
    assert res.proceeds_lost == D("1014317.47")
    assert res.incremental_equity == D("1004174.30")
    assert "$1,004,174.30" in " ".join(res.rationale)
    assert "the difference of $1,014,317.47 is additional equity" not in " ".join(res.rationale)


def test_free_rent_coverage_is_reported_beside_normalized_coverage(res):
    y1 = res.returns_at_ask.years[0]
    assert round(y1["dscr"], 2) == 1.25 and round(y1["cash_dscr"], 2) == 1.16
    assert any("1.16x" in f and "abat" in f for f in res.flags)


def test_year_one_start_is_stated_and_a_rent_change_inside_it_is_held(res, ld, replay):
    assert res.year1_start.isoformat() == "2026-01-01"
    gov = lease_ai.resolve(replay.proposals, ld.packet)
    late = lease_ai.Decision(field="rent_effective_date", action="correct", reviewer="a", value="2026-04-01",
                             reason="test")
    ds = [d for d in lease_ai.accept_all(gov, "a") if d.field != "rent_effective_date"] + [late]
    acc, notes = lease_ai.apply_decisions(gov, ds)
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.status == "HOLD" and any("2026-04-01" in h for h in r.holds)


# ------------------------------------------------------ structured lease pages

def lease_page(lines_extra=(), drop=()):
    x = gen.default_spec()["leases"][0]
    lines = [f"Tenant: {x['tenant']}", f"Suite: {x['suite']}", f"Rentable area: {x['sf']} SF",
             f"Commencement date: {x['commencement']}", f"Expiration date: {x['expiration']}",
             "Annual base rent per SF: $9.50", "Monthly base rent: $14,250.00", "Expense recovery: NNN",
             "Tenant termination right: None", *lines_extra]
    return gen.pdf("BASIC LEASE PROVISIONS", [ln for ln in lines if not ln.startswith(tuple(drop))])


def test_second_rent_line_on_a_lease_summary_does_not_win(tmp_path):
    ld = build(tmp_path, extra={"lease_suite_200.pdf": lease_page(["Monthly base rent: $1,000.00"])})
    acc, _ = accepted_terms(lease_ai.load_recording(acquisition.load().packet))
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.status == "HOLD" and r.underwritten is None
    assert any("Suite 200" in h and "more than once" in h for h in r.holds)


def test_lease_summary_missing_its_rent_holds_instead_of_crashing(tmp_path):
    ld = build(tmp_path, extra={"lease_suite_200.pdf": lease_page(drop=("Monthly base rent",))})
    acc, _ = accepted_terms(lease_ai.load_recording(acquisition.load().packet))
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.status == "HOLD" and any("Suite 200" in h for h in r.holds)


# --------------------------------------------- model output: fail closed

def test_a_real_quote_offered_for_the_wrong_field_is_rejected(ld):
    p = lease_ai.check_terms({"terms": [term("monthly_base_rent", "49500.00", "for a total abatement of $49,500.00")]},
                             ld.packet, "t")[0]
    assert p.status == "rejected" and "does not read as" in p.note
    p = lease_ai.check_terms({"terms": [term("expiration_date", "2027-12-31",
                             "right to terminate the Lease effective December 31, 2027 by giving Landlord")]},
                             ld.packet, "t")[0]
    assert p.status == "rejected"
    ok = lease_ai.check_terms({"terms": [term("abatement_total", "49500.00", "for a total abatement of $49,500.00")]},
                              ld.packet, "t")[0]
    assert ok.status == "found"


def test_text_terms_must_be_visible_in_their_quote(ld):
    bad = lease_ai.check_terms({"terms": [term("tenant_name", "Someone Else LLC", "(\"Landlord\") and Northgate "
                               "Fastener Supply (fictional)")]}, ld.packet, "t")[0]
    assert bad.status == "rejected"
    bad = lease_ai.check_terms({"terms": [term("amendment_controls", "yes", "Except as amended hereby, the Lease "
                               "remains in full force and effect.")]}, ld.packet, "t")[0]
    assert bad.status == "rejected"


def test_every_field_of_every_lease_document_must_be_answered(ld, replay):
    out = lease_ai.check_terms({"terms": []}, ld.packet, "t")
    assert len(out) == 2 * len(lease_ai.FIELDS) and {p.status for p in out} == {"omitted"}
    gov = lease_ai.resolve(out, ld.packet)
    assert gov.holds and not gov.facts


def test_a_rejected_amended_term_does_not_fall_back_to_the_old_lease(ld, replay):
    props = [p for p in replay.proposals if not (p.filename == AMEND and p.field == "monthly_base_rent")]
    props += lease_ai.check_terms({"terms": [term("monthly_base_rent", "16500.00", "installments of $99,999.00")]},
                                  ld.packet, "t")[:1]
    gov = lease_ai.resolve(props, ld.packet)
    assert "monthly_base_rent" in gov.unresolved and "monthly_base_rent" not in gov.facts
    assert "not used in its place" in gov.unresolved["monthly_base_rent"]["why"]
    acc, notes = lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, "analyst-1"), ld.packet)
    assert acc is None and any("Monthly base rent" in n for n in notes)       # accepting the rest is not enough
    # the analyst reads the amendment and supplies the value: it enters as an override, not a citation
    supply = lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-1",
                               value="16500.00", reason="Read section 2 of the amendment.")
    acc, notes = lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, "analyst-1") + [supply], ld.packet)
    assert not notes and acc.facts["monthly_base_rent"].validation == "unvalidated"
    assert acc.facts["monthly_base_rent"].filename == AMEND
    # a required term cannot be waved through as "not stated"
    waive = lease_ai.Decision(field="monthly_base_rent", action="not_stated", reviewer="analyst-1")
    assert lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, "analyst-1") + [waive], ld.packet)[0] is None


def test_an_amendment_in_the_packet_with_no_answers_holds(ld, replay):
    lease_only = [p for p in replay.proposals if p.filename == LEASE]
    gov = lease_ai.resolve(lease_only, ld.packet)
    assert gov.holds and "monthly_base_rent" not in gov.facts


def test_accepted_terms_for_another_suite_or_tenant_are_not_applied(ld, replay):
    acc, _ = accepted_terms(replay)
    wrong = acc.model_copy(update={"facts": {**acc.facts, "suite": acc.facts["suite"].model_copy(update={"text": "200"})}})
    r = acquisition.run_acquisition(ld, {"100": wrong})
    assert r.status == "HOLD" and any("Suite 100" in h and "names suite" in h for h in r.holds)
    other = acc.model_copy(update={"facts": {**acc.facts, "tenant_name": acc.facts["tenant_name"].model_copy(
        update={"text": "Unrelated Tenant Co. (fictional)"})}})
    r = acquisition.run_acquisition(ld, {"100": other})
    assert r.status == "HOLD" and any("tenant" in h.lower() for h in r.holds)


# ----------------------------------------------------- corrections and history

def test_a_correction_is_an_override_not_a_validated_citation(ld, replay):
    gov = lease_ai.resolve(replay.proposals, ld.packet)
    fix = lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-2", value="17000.00",
                            reason="Estoppel states 17,000.")
    acc, notes = lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, "analyst-1") + [fix])
    assert not notes
    f = acc.facts["monthly_base_rent"]
    assert f.amount == D("17000.00") and f.validation == "unvalidated" and "override" in f.validation_note.lower()
    assert acc.facts["expiration_date"].validation == "valid"
    assert "override" in acc.source


def test_decision_history_is_kept_and_accept_all_does_not_erase_a_correction(ld, replay):
    gov = lease_ai.resolve(replay.proposals, ld.packet)
    events = lease_ai.accept_all(gov, "analyst-1")
    events.append(lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-2",
                                    value="17000.00", reason="first"))
    events.append(lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-3",
                                    value="17250.00", reason="second"))
    events += lease_ai.accept_all(gov, "analyst-1", events)
    acc, _ = lease_ai.apply_decisions(gov, events)
    assert acc.facts["monthly_base_rent"].amount == D("17250.00")
    log = lease_ai.history(gov, events)
    assert sum("Monthly base rent" in line for line in log) >= 3 and any("first" in x for x in log)


def test_lease_decisions_are_stored_append_only(store, ld):
    sid = uuid.uuid4().hex
    d = lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="a", value="17000", reason="r")
    store.record_lease_decision(sid, ld.packet.packet_hash, d.model_dump(), "$16,500")
    store.record_lease_decision(sid, ld.packet.packet_hash, d.model_dump(), "$16,500")
    rows = store.lease_decisions(sid, ld.packet.packet_hash)
    assert len(rows) == 2 and rows[0]["proposed"] == "$16,500" and rows[0]["created_at"]
    assert store.lease_decisions(uuid.uuid4().hex, ld.packet.packet_hash) == []
    con = sqlite3.connect(store.path)
    for sql in ("UPDATE lease_decisions SET value='1'", "DELETE FROM lease_decisions"):
        with pytest.raises(sqlite3.DatabaseError):
            con.execute(sql)
    con.close()


# ------------------------------------------------------------- the workbook

def test_workbook_offers_only_inputs_the_layout_honors_and_cites_its_rows(res, ld):
    wb = load_workbook(io.BytesIO(acq_model.build_workbook(res, ld)))
    a = wb["Assumptions"]
    by_label = {a[f"A{r}"].value: a[f"B{r}"] for r in range(2, a.max_row + 1) if a[f"A{r}"].value}
    blue = lambda c: c.font.color is not None and str(c.font.color.rgb).endswith("0000FF")      # noqa: E731
    fixed = [k for k in by_label if k.startswith(("Hold, years", "Loan term, months"))]
    assert len(fixed) == 2 and not any(blue(by_label[k]) for k in fixed)
    assert sum(blue(c) for c in by_label.values()) == len(by_label) - 2
    rr = wb["RentRoll"]
    cells = [str(c.value) for row in rr.iter_rows(min_row=2) for c in row if c.value]
    assert sum("rent_roll.csv, row" in v for v in cells) == 6
    assert any("lease_suite_100_first_amendment.pdf, page 1" in v for v in cells)
    assert any("lease_suite_200.pdf, page 1" in v for v in cells)
    t12 = [str(c.value) for row in wb["T12"].iter_rows(min_row=2) for c in row if c.value]
    assert sum("t12_monthly.csv, rows" in v for v in t12) >= 8


def test_formula_evaluator_follows_excel_precedence():
    wb = XlWorkbook()
    ws = wb.active
    ws.title = "S"
    for ref, f in (("A1", "=-1^2"), ("A2", "=2^3^2"), ("A3", "=-2^2+10"), ("A4", "=MAX(1,7,3)-MIN(4,2)"),
                   ("A5", "=2*-3^2")):
        ws[ref] = f
    buf = io.BytesIO()
    wb.save(buf)
    w = Workbook(buf.getvalue())
    assert [w.value("S", r) for r in ("A1", "A2", "A3", "A4", "A5")] == [1.0, 64.0, 14.0, 5.0, 18.0]


# -------------------------------------------------- periodic review identity

def run_review(build, store, mutate):
    return pipeline.run_periodic_review(build("03_periodic_review", mutate), store, uuid.uuid4().hex)


@pytest.mark.parametrize("key,value,needle", [("borrower", "", "borrower"), ("loan", None, "loan"),
                                              ("guarantor", "Someone Else (G-09)", "guarantor")])
def test_facility_terms_that_do_not_identify_this_review_block_the_covenant(build, store, key, value, needle):
    r = run_review(build, store, lambda s: s["terms"].__setitem__(key, value))
    c = r.draft["content"]
    dscr = next(x for x in c["rows"] if x["key"] == "dscr")
    assert dscr["draft"] is None and dscr["status"] == "BLOCKED"
    assert any(needle in e.lower() for e in c["blocking_errors"])


# ------------------------------------------------------- evaluation scoring

def test_eval_scorer_separates_exact_matches_from_presence_and_omission():
    import eval_lease_abstract as ev
    assert ev.classify("monthly_base_rent", {"status": "found", "value": "16500.00"}, "found", "16500") == "exact"
    assert ev.classify("monthly_base_rent", {"status": "found", "value": "16500.00"}, "found", "16000") == \
        "wrong_value_passed_checks"
    assert ev.classify("termination_fee", {"status": "found", "value": "3 months rent"}, "found",
                       "three months of base rent") == "reported_not_scored_for_meaning"
    assert ev.classify("termination_notice", {"status": "found", "value": "9 months prior written notice"},
                       "found", "nine (9) months") == "exact"
    assert ev.classify("termination_notice", {"status": "found", "value": "9 months prior written notice"},
                       "found", "6 months") == "wrong_value_passed_checks"
    assert ev.classify("suite", {"status": "found", "value": "300"}, "found", "Suite 300") == "same_after_normalizing"
    assert ev.classify("security_deposit", {"status": "not_stated"}, "omitted", "") == "omitted_by_model"
    assert ev.classify("security_deposit", {"status": "not_stated"}, "not_stated", "") == "correct_abstention"
    assert ev.classify("tenant_name", {"status": "found", "value": "Acme Co. (fictional)"}, "found",
                       "ACME CO. (fictional)") == "exact"
    assert ev.classify("tenant_name", {"status": "found", "value": "Acme Co. (fictional)"}, "found",
                       "Other Co.") == "wrong_value_passed_checks"
