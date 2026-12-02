"""Acquisition demo: rent roll against leases, T-12 normalization, loan sizing,
model-assisted lease abstraction with citation checks, and the Excel model."""
from __future__ import annotations

import copy
import io
import json
import zipfile
from decimal import Decimal as D
from pathlib import Path

import pytest
from openpyxl import load_workbook

import generate_acquisition as gen
from studio import acq_model, acquisition, lease_ai
from studio.acquisition import Assumptions
from xl_eval import Workbook

ROOT = Path(__file__).resolve().parent.parent
LEASE, AMEND = "lease_suite_100.pdf", "lease_suite_100_first_amendment.pdf"


@pytest.fixture(scope="module")
def ld():
    return acquisition.load()


@pytest.fixture(scope="module")
def replay(ld):
    return lease_ai.load_recording(ld.packet)


def accepted_terms(replay, decisions=None):
    gov = lease_ai.resolve(replay.proposals)
    acc, notes = lease_ai.apply_decisions(gov, decisions or lease_ai.accept_all(gov, "analyst-1"))
    return acc, notes


@pytest.fixture(scope="module")
def res(ld, replay):
    acc, notes = accepted_terms(replay)
    assert not notes
    return acquisition.run_acquisition(ld, {"100": acc})


def build(tmp_path, mutate=None, extra=None):
    spec = gen.default_spec()
    if mutate:
        mutate(spec)
    return acquisition.load(gen.build_package(spec, tmp_path, extra))


def stated(tmp_path, mutate):
    """Run a mutated package with Suite 100 terms supplied directly, so a test can
    isolate the rules-based parts from the recorded model run."""
    ld = build(tmp_path, mutate)
    base = acquisition.load()
    acc, _ = accepted_terms(lease_ai.load_recording(base.packet))
    return acquisition.run_acquisition(ld, {"100": acc})


# ------------------------------------------------------------ fixture hygiene

def test_package_is_reproducible_and_holds_no_answers(tmp_path):
    a, b = gen.build_package(out_dir=tmp_path / "a"), gen.build_package(out_dir=tmp_path / "b")
    assert a.read_bytes() == b.read_bytes() == (ROOT / "packages" / "05_acquisition.zip").read_bytes()
    with zipfile.ZipFile(a) as z:
        manifest = json.loads(z.read("manifest.json"))
    assert set(manifest) == {"package", "synthetic", "notice", "files"}
    assert all(set(f) == {"name", "sha256", "bytes"} for f in manifest["files"])


def test_every_document_is_marked_fictional_and_every_fact_validates(ld):
    assert not ld.issues
    assert all("FICTIONAL TEACHING DOCUMENT" in p for d in ld.packet.docs if d.kind == "pdf" for p in d.pages)
    assert ld.facts and all(f.validation == "valid" for f in ld.facts)


def test_application_code_does_not_import_the_acquisition_generator():
    for f in [ROOT / "app.py", *sorted((ROOT / "studio").glob("*.py"))]:
        assert "generate_acquisition" not in f.read_text(encoding="utf-8"), f.name


# ---------------------------------------------- held until the lease is read

def test_without_accepted_lease_terms_the_underwriting_is_held(ld):
    r = acquisition.run_acquisition(ld)
    assert r.status == "HOLD" and r.recommendation == "NO RECOMMENDATION"
    assert r.underwritten is None and r.normalized_noi is None and r.supportable_price is None
    assert any("Suite 100" in h and "prose lease" in h for h in r.holds)
    row = next(s for s in r.suites if s.suite == "100")
    assert row.status == "NOT ABSTRACTED" and row.uw_annual_rent is None
    # the seller's case is still shown, labelled, for comparison
    assert r.as_marketed.loan == D("8580000.00") and r.as_marketed.binding == "maximum loan to price"


def test_documents_tie_out_before_any_adjustment(ld):
    checks = {c["check"]: c["result"] for c in acquisition.run_acquisition(ld).checks}
    assert set(checks.values()) == {"TIES"} and len(checks) == 3


# ------------------------------------------------------------ canonical case

def test_canonical_underwriting(res):
    assert res.status == "COMPLETE" and res.recommendation == "REPRICE"
    assert res.om_noi == D("858000.00") and res.normalized_noi == D("731703.90")
    assert res.normalized_ncf == D("717303.90")
    assert {s.key: s.amount for s in res.bridge} == {
        "one_time": D("-45000.00"), "rent_100": D("-18000.00"), "vacancy": D("-32130.00"), "mgmt": D("-31166.10")}
    assert res.om_noi + sum(s.amount for s in res.bridge) == res.normalized_noi
    assert res.supportable_price == D("11256983.08")
    assert f"{res.cap_at_ask:.4f}" == "0.0554"
    u = res.underwritten
    assert (u.loan, u.binding, u.dscr) == (D("7565682.53"), "minimum DSCR", D("1.25"))
    assert u.by_ltv == D("8580000.00") and u.by_debt_yield == D("8130043.33")
    assert res.proceeds_lost == D("1014317.47")
    assert res.abatement == D("49500.00")


def test_rent_roll_reconciliation(res):
    rows = {s.suite: s for s in res.suites}
    assert [rows[k].status for k in ("100", "200", "300", "400", "500", "600")] == [
        "DISAGREES", "TIES", "TIES", "DISAGREES", "TIES", "VACANT"]
    assert "Monthly rent: rent roll $18,000, lease $16,500." in rows["100"].differences
    assert rows["100"].lease_source.startswith("model, analyst reviewed")
    assert rows["400"].differences == ["Expiration: rent roll 2029-06-30, lease 2027-06-30."]
    assert rows["400"].lease_source == "rules"


def test_returns_and_flags(res):
    x, y = res.returns_at_ask, res.returns_at_supportable
    assert round(x.levered_irr, 4) == -0.0128 and round(y.levered_irr, 4) == 0.0750
    assert round(x.unlevered_irr, 4) == 0.0328 and round(x.equity_multiple, 2) == 0.94
    assert x.years[0]["noi"] == pytest.approx(float(res.normalized_noi))
    assert x.years[0]["abatement"] == 49500.0 and x.years[1]["abatement"] == 0.0
    z = res.stress
    assert (z["suite"], z["year"], z["termination_date"]) == ("100", 3, "2027-12-31")
    assert round(z["stressed_dscr"], 2) == 0.82 and z["stressed_dscr"] < 1 < z["base_dscr"]
    flags = " ".join(res.flags)
    assert "abated after closing" in flags and "termination right" in flags and "rollover" in flags
    assert any("estoppel" in c for c in res.conditions) and any("Seller credit" in c for c in res.conditions)


def test_sensitivity_grid_moves_the_right_way(res):
    g = res.sensitivity["levered_irr"]
    assert len(g) == 5 and all(len(r) == 5 for r in g)
    assert all(a > b for row in g for a, b in zip(row, row[1:]))          # a higher exit cap lowers the return
    assert all(g[i][j] > g[i + 1][j] for i in range(4) for j in range(5))  # a higher price lowers the return
    assert g[4][2] == pytest.approx(res.returns_at_ask.levered_irr)


def test_assumptions_are_inputs_not_constants(ld, replay):
    acc, _ = accepted_terms(replay)
    base = acquisition.run_acquisition(ld, {"100": acc})
    r = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(vacancy_pct=D("0.05"), target_cap=D("0.06")))
    assert r.normalized_noi < base.normalized_noi and r.supportable_price != base.supportable_price
    easy = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(target_cap=D("0.055")))
    assert easy.recommendation == "PROCEED TO COMMITTEE AT THE ASKING PRICE"
    hard = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(target_cap=D("0.08")))
    assert hard.recommendation == "PASS AT THIS PRICING"


# ------------------------------------------------------------- rules: T-12

def test_one_time_income_is_removed_but_recurring_other_income_stays(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"].append(("other_income", "Antenna license", "500.00"))
    r = stated(tmp_path, mutate)
    assert r.uw["Other recurring income"] == D("6000.00")
    assert [s.key for s in r.bridge].count("one_time") == 1
    assert r.checks[0]["result"] == "DISAGREES"          # the OM NOI no longer equals this T-12


def test_a_management_fee_already_in_the_t12_is_not_imputed_twice(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"].append(("expense", "Management fee", "3000.00"))    # 36,000 a year, above 3% of EGI
    r = stated(tmp_path, mutate)
    assert "mgmt" not in [s.key for s in r.bridge]
    assert r.uw["Expense: Management fee"] == D("-36000.00")


@pytest.mark.parametrize("months", [gen.T12_MONTHS[1:], gen.T12_MONTHS[:6] + gen.T12_MONTHS[7:] + ["2025-12"]])
def test_t12_must_be_twelve_consecutive_months(tmp_path, months):
    r = stated(tmp_path, lambda s: s["t12"].__setitem__("months", months))
    assert r.status == "HOLD" and r.underwritten is None
    assert any("twelve consecutive months" in h for h in r.holds)


def test_unreadable_t12_amount_blocks_instead_of_dropping_the_row(tmp_path):
    def mutate(spec):
        spec["t12"]["lines"][2] = ("expense", "Property taxes", "eleven thousand")
    r = stated(tmp_path, mutate)
    assert r.status.startswith("BLOCKED") and r.as_marketed is None and r.normalized_noi is None


def test_missing_term_sheet_holds_loan_sizing(tmp_path):
    r = stated(tmp_path, lambda s: s.__setitem__("term_sheet", None))
    assert r.status == "HOLD" and r.as_marketed is None and r.underwritten is None


def test_tampered_document_blocks_everything(tmp_path):
    good = gen.build_package(out_dir=tmp_path / "g")
    bad = tmp_path / "bad.zip"
    forged = gen.om_pdf({**gen.default_spec()["om"], "in_place_noi": "958000"})
    with zipfile.ZipFile(good) as zin, zipfile.ZipFile(bad, "w") as zout:
        for n in zin.namelist():
            zout.writestr(n, forged if n == "offering_memorandum_summary.pdf" else zin.read(n))
    r = acquisition.run_acquisition(acquisition.load(bad))
    assert r.status.startswith("BLOCKED") and r.as_marketed is None and not r.recommendation


def test_rent_roll_area_or_rent_that_disagrees_with_a_rules_lease_is_flagged(tmp_path):
    def mutate(spec):
        spec["leases"][0]["monthly"] = "13500"          # Suite 200 lease says less than the rent roll
        spec["leases"][0]["psf"] = "9.00"
    r = stated(tmp_path, mutate)
    row = next(s for s in r.suites if s.suite == "200")
    assert row.status == "DISAGREES" and row.uw_annual_rent == D("162000")
    assert any(s.key == "rent_200" and s.amount == D("-9000.00") for s in r.bridge)


# ------------------------------------------- model output is checked, not trusted

def term(field, value, quote, filename=AMEND, page=1, status="found"):
    return {"filename": filename, "field": field, "status": status, "value": value, "page": page, "quote": quote}


def one(ld, t):
    return lease_ai.check_terms({"terms": [t]}, ld.packet, "test")[0]


def test_recording_matches_the_bundled_documents_and_passes_every_check(ld, replay):
    assert replay.ok and replay.model and replay.prompt_version == lease_ai.PROMPT_VERSION
    assert replay.usage["input_tokens"] > 0 and replay.latency_s > 0
    found = [p for p in replay.proposals if p.status == "found"]
    assert not [p for p in replay.proposals if p.status == "rejected"]
    assert len(found) >= 15 and all(p.fact.validation == "valid" and "model" in p.fact.provenance for p in found)
    # abstention: the lease points to a separate letter for the deposit, so no amount is asserted
    assert all(p.status == "not_stated" for p in replay.proposals if p.field == "security_deposit")


def test_governing_terms_come_from_the_later_amendment(replay):
    gov = lease_ai.resolve(replay.proposals)
    assert not gov.holds
    assert gov.facts["monthly_base_rent"].amount == D("16500.00")
    assert gov.facts["expiration_date"].day.isoformat() == "2030-12-31"
    assert gov.facts["rentable_sf"].amount == D("24000")              # unchanged terms carry from the lease
    assert gov.facts["rentable_sf"].filename == LEASE
    changed = {c["field"] for c in gov.changed}
    assert {"base_rent_psf", "monthly_base_rent", "expiration_date", "termination_option"} <= changed


@pytest.mark.parametrize("t,why", [
    (term("monthly_base_rent", "16500.00", "payable in equal monthly installments of $16,750.00"), "not found"),
    (term("monthly_base_rent", "15500.00", "payable in equal monthly installments of $16,500.00"), "does not appear"),
    (term("monthly_base_rent", "16500.00", "payable in equal monthly installments of $16,500.00", page=4), "page"),
    (term("monthly_base_rent", "16500.00", "payable in equal monthly installments of $16,500.00",
          filename="rent_roll.csv"), "not a lease document"),
    (term("expiration_date", "2031-12-31", "the Expiration Date shall be December 31, 2030"), "does not appear"),
    (term("monthly_base_rent", "sixteen", "payable in equal monthly installments of $16,500.00"), "readable"),
    (term("base_rent_psf", "8.25", "$8.25"), "too short"),
    (term("monthly_base_rent", "6500.00", "payable in equal monthly installments of $16,500.00"), "does not appear"),
])
def test_a_wrong_quote_page_document_or_value_is_rejected(ld, t, why):
    p = one(ld, t)
    assert p.status == "rejected" and p.fact is None and why in p.note


def test_a_correct_citation_is_accepted_across_a_line_break(ld):
    p = one(ld, term("termination_effective_date", "2027-12-31",
                     "right to terminate the Lease effective December 31, 2027 by giving Landlord not less than"))
    assert p.status == "found" and p.fact.day.isoformat() == "2027-12-31" and p.fact.page == 1


@pytest.mark.parametrize("quote,ok", [
    ("commencing on the 1st day of March, 2022", True), ("made this 12th day of November, 2021", False),
    ("commencing on March 1, 2022", True), ("commencing on Mar. 1st, 2022", True), ("on 1 March 2022", True),
    ("Lease Years 1-2 (03/01/2022 to 02/29/2024)", True), ("effective 3/1/2022", True), ("on 2022-03-01", True),
    ("from March 11, 2022", False), ("from March 1, 2023", False),
    ("from April 1, 2022 through March 31, 2023", False),            # month, day and year present, but not as one date
    ("the 1st day of the Term, being in March of 2022", False),
])
def test_a_date_must_be_written_out_whole_in_its_quote(quote, ok):
    from datetime import date
    assert lease_ai._in_quote("date", date(2022, 3, 1), quote) is ok


def test_a_term_reported_twice_is_used_neither_time(ld):
    q = "payable in equal monthly installments of $16,500.00"
    out = lease_ai.check_terms({"terms": [term("monthly_base_rent", "16500.00", q)] * 2}, ld.packet, "test")
    twice = [p for p in out if p.field == "monthly_base_rent" and p.filename == AMEND]
    assert [p.status for p in twice] == ["rejected", "rejected"] and not any(p.fact for p in out)


def test_malformed_model_output_never_raises(ld):
    for junk in ({}, {"terms": None or []}, {"terms": ["x", 3, None]}, {"terms": [{"field": "suite"}]},
                 {"terms": [term("suite", "100", "x" * 5000)]}):
        assert all(p.fact is None for p in lease_ai.check_terms(junk, ld.packet, "test"))


def _drop(replay, doc_type, field):
    return [p for p in replay.proposals if not (p.doc_type == doc_type and p.field == field)]


def test_amendment_without_a_validated_date_or_control_clause_does_not_govern(replay):
    assert any("order of the documents" in h for h in
               lease_ai.resolve(_drop(replay, "lease_amendment_prose", "document_date")).holds)
    g = lease_ai.resolve(_drop(replay, "lease_amendment_prose", "amendment_controls"))
    assert any("controls" in h for h in g.holds) and not g.facts
    assert lease_ai.apply_decisions(g, [])[0] is None


def test_amendment_dated_before_the_lease_does_not_govern(ld, replay):
    props = _drop(replay, "lease_prose", "document_date")
    late = one(ld, term("document_date", "2021-02-03", "made as of February 3, 2021 between", filename=LEASE))
    late.fact = late.fact.model_copy(update={"day": late.fact.day.replace(year=2026)})
    assert any("not dated after" in h for h in lease_ai.resolve(props + [late]).holds)


def test_recording_is_ignored_for_different_document_bytes(tmp_path):
    def mutate(spec):
        spec["amendment_100"]["monthly"] = "$15,000.00"
    other = build(tmp_path, mutate)
    r = lease_ai.load_recording(other.packet)
    assert not r.ok and "different document bytes" in r.reason and not r.proposals
    assert acquisition.run_acquisition(other).status == "HOLD"


def test_recording_from_another_prompt_version_or_missing_file_is_not_replayed(ld, tmp_path):
    rec = json.loads(lease_ai.RECORDING.read_text(encoding="utf-8"))
    p = tmp_path / "old.json"
    p.write_text(json.dumps({**rec, "prompt_version": "lease-abstract/0"}), encoding="utf-8")
    assert not lease_ai.load_recording(ld.packet, p).ok
    assert not lease_ai.load_recording(ld.packet, tmp_path / "absent.json").ok


# ------------------------------------------------------- analyst acceptance

def test_nothing_reaches_underwriting_until_every_term_has_a_decision(replay):
    gov = lease_ai.resolve(replay.proposals)
    some = lease_ai.accept_all(gov, "analyst-1")[:-1]
    acc, notes = lease_ai.apply_decisions(gov, some)
    assert acc is None and any("no analyst decision" in n for n in notes)
    assert lease_ai.apply_decisions(gov, lease_ai.accept_all(gov, " "))[0] is None       # a reviewer is required


def test_a_correction_is_attributed_keeps_the_proposal_and_recalculates(ld, replay):
    gov = lease_ai.resolve(replay.proposals)
    ds = [d for d in lease_ai.accept_all(gov, "analyst-1") if d.field != "monthly_base_rent"]
    fix = lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-2", value="17000.00",
                            reason="Estoppel received 2025-12-10 states $17,000.")
    acc, notes = lease_ai.apply_decisions(gov, ds + [fix])
    assert not notes
    f = acc.facts["monthly_base_rent"]
    assert f.validation == "unvalidated"                  # an override is not a validated citation
    assert f.amount == D("17000.00") and "analyst correction by analyst-2" in f.provenance
    assert "the model proposed $16,500" in f.provenance
    r = acquisition.run_acquisition(ld, {"100": acc})
    assert r.uw["Base rent (governing leases)"] == D("825000.00")
    assert next(s for s in r.bridge if s.key == "rent_100").amount == D("-12000.00")
    assert any("rate per SF times its area" in d for d in next(s for s in r.suites if s.suite == "100").differences)
    no_reason = lease_ai.Decision(field="monthly_base_rent", action="correct", reviewer="analyst-2", value="17000")
    assert lease_ai.apply_decisions(gov, ds + [no_reason])[0] is None


# ---------------------------------------------------------- the Excel model

@pytest.fixture(scope="module")
def xl(res, ld):
    return acq_model.build_workbook(res, ld)


def test_workbook_formulas_reproduce_the_engine(res, xl):
    wb = Workbook(xl)
    x = res.returns_at_ask
    for sheet, label, expected in [
        ("Bridge", "Underwritten NOI", float(res.normalized_noi)), ("Bridge", "Check", 0.0),
        ("Debt", "Loan (the lowest", x.loan), ("Debt", "Annual debt service", x.years[0]["debt_service"]),
        ("Debt", "Loan balance at exit", x.loan_balance_at_exit),
        ("Debt", "Loan proceeds lost", float(res.proceeds_lost)),
        ("Returns", "Equity required", x.equity), ("Returns", "Going-in cap rate", x.going_in_cap),
        ("Returns", "Price that delivers", float(res.supportable_price)),
        ("Returns", "Net sale proceeds", x.net_sale_proceeds),
        ("Returns", "Unlevered IRR", x.unlevered_irr), ("Returns", "Levered IRR", x.levered_irr),
        ("Returns", "Equity multiple", x.equity_multiple), ("Returns", "Year-1 cash on cash", x.year1_cash_on_cash),
        ("Returns", "Average cash on cash", x.avg_cash_on_cash),
    ]:
        assert wb.find(sheet, label) == pytest.approx(expected, rel=1e-9, abs=0.01), label
    assert wb.value("Debt", "C6") == pytest.approx(float(res.as_marketed.loan))
    for i, row in enumerate(res.sensitivity["levered_irr"]):
        for j, v in enumerate(row):
            assert wb.value("Sensitivity", f"{'BCDEF'[j]}{3 + i}") == pytest.approx(v, abs=1e-9)
    for y, line in enumerate(x.years):
        col = "BCDEF"[y]
        noi_row = next(c.row for c in wb.wb["CashFlow"]["A"] if c.value == "Net operating income")
        assert wb.value("CashFlow", f"{col}{noi_row}") == pytest.approx(line["noi"])


def test_workbook_is_formulas_with_labelled_inputs_not_pasted_numbers(xl):
    wb = load_workbook(io.BytesIO(xl))
    assert wb.sheetnames == ["Notes", "Assumptions", "RentRoll", "T12", "CashFlow", "Debt", "Bridge", "Returns",
                             "Sensitivity"]
    for name in ("CashFlow", "Debt", "Bridge", "Returns", "Sensitivity"):
        numeric = [c for row in wb[name].iter_rows() for c in row if isinstance(c.value, (int, float))
                   and not isinstance(c.value, bool)]
        assert all(c.value == 0 for c in numeric), f"{name} holds a pasted number at {numeric[0].coordinate}"
        assert sum(isinstance(c.value, str) and c.value.startswith("=") for row in wb[name].iter_rows() for c in row) >= 7
    inputs = [c for row in wb["Assumptions"].iter_rows(min_row=2, min_col=2, max_col=2) for c in row]
    blue = [c for c in inputs if c.font.color is not None and str(c.font.color.rgb).endswith("0000FF")]
    assert len(inputs) == 21 and len(blue) == 19          # the hold and the loan term are shown, not offered
    assert all(wb["Assumptions"][f"C{c.row}"].value for c in inputs)          # every input names its source


def test_changing_a_workbook_input_moves_the_outputs_like_the_engine(res, ld, xl, replay):
    wb = load_workbook(io.BytesIO(xl))
    wb["Assumptions"]["B2"] = float(res.supportable_price)        # bid the supportable price
    wb["Assumptions"]["B4"] = 0.04                                 # and a 4% management fee
    buf = io.BytesIO()
    wb.save(buf)
    acc, _ = accepted_terms(replay)
    r = acquisition.run_acquisition(ld, {"100": acc}, Assumptions(mgmt_fee_pct=D("0.04")))
    x = acquisition._returns("", float(res.supportable_price), r, r.assumptions)
    w = Workbook(buf.getvalue())
    assert w.find("Returns", "Levered IRR") == pytest.approx(x.levered_irr, abs=1e-9)
    assert w.find("Debt", "Loan (the lowest") == pytest.approx(x.loan, abs=0.01)
    assert w.find("Bridge", "Check") == pytest.approx(0.0, abs=1e-6)


def test_workbook_is_refused_for_an_incomplete_underwriting(ld):
    with pytest.raises(ValueError):
        acq_model.build_workbook(acquisition.run_acquisition(ld), ld)


# ------------------------------------------------------------------ exports

def test_ic_brief_cites_sources_and_says_what_it_is(res, ld, replay):
    acc, _ = accepted_terms(replay)
    facts = {**ld.by_id, **{f.fact_id: f for f in acc.facts.values()}}
    md = acquisition.ic_brief(res, facts)
    for needle in ("Recommendation: REPRICE", "$731,703.90", "$11,256,983.08", "lease_suite_100_first_amendment.pdf",
                   "payable in equal monthly installments of $16,500.00", "accepted by analyst-1",
                   "Year 1 starts 2026-01-01", "Year-1 cash coverage after the abated rent is 1.16x", "$1,004,174.30",
                   "financing_term_sheet.pdf, page 1", "not an approval to buy or to lend"):
        assert needle in md, needle
    held = acquisition.ic_brief(acquisition.run_acquisition(ld), ld.by_id)
    assert "NO RECOMMENDATION" in held and "Open items" in held and "$731,703.90" not in held


def test_committed_sample_outputs_match_the_engine(ld, replay):
    # the CLI's --accept flag is recorded as an automatic acceptance, not as an analyst
    gov = lease_ai.resolve(replay.proposals, ld.packet)
    events = lease_ai.accept_all(gov, lease_ai.AUTO)
    acc, notes = lease_ai.apply_decisions(gov, events, ld.packet)
    assert not notes and "not analyst reviewed" in acc.source
    r = acquisition.run_acquisition(ld, {"100": acc})
    facts = {**ld.by_id, **{f.fact_id: f for f in acc.facts.values()}}
    assert (ROOT / "sample_outputs" / "acquisition_ic_brief.md").read_text(encoding="utf-8") == \
        acquisition.ic_brief(r, facts, lease_ai.history(gov, events))
    w = Workbook((ROOT / "sample_outputs" / "acquisition_model.xlsx").read_bytes())
    assert w.find("Returns", "Levered IRR") == pytest.approx(r.returns_at_ask.levered_irr, abs=1e-9)
    assert w.find("Bridge", "Check") == pytest.approx(0.0, abs=1e-6)


def test_mutating_a_lease_changes_dependent_outputs(tmp_path):
    def mutate(spec):
        spec["rent_roll"]["rows"][2] = ("300", "Orrin Tool and Die (fictional)", "20000", "2020-09-01", "2028-08-31",
                                        "9.60", "16000.00", "NNN")
        spec["leases"][1].update(psf="9.60", monthly="16000")
        spec["t12"]["lines"][0] = ("base_rent", "Base rent", "70750.00")
        spec["om"]["in_place_noi"] = "870000"
    r = stated(tmp_path, mutate)
    assert r.status == "COMPLETE" and r.checks[0]["result"] == "TIES"
    base = copy.deepcopy(r.uw["Base rent (governing leases)"])
    assert base == D("831000.00") and r.normalized_noi > D("731703.90")
