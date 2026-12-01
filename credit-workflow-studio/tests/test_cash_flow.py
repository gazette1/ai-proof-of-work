from decimal import Decimal as D

import pytest

from studio import cashflow, pipeline
from studio.cashflow import Override

RECEIPT = {"date": "2025-06-30", "account_alias": "ACCT-1001", "owner_id": "G-01", "counterparty_id": "P-01",
           "event_ref": "DIST-A", "description": "Partnership distribution received", "amount": "40000.00"}


def test_baseline_bridge():
    ld, r = pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"])
    assert r.status == "COMPLETE" and r.policy_version == "DEMO-CF-2"
    assert (r.gross_inflow, r.available, r.debt_service) == (D(220000), D(120000), D(80000))
    assert r.coverage == D("1.50") and r.surplus == D(40000)
    assert r.line("passthrough").included is None and r.line("passthrough").observed == D(90000)
    assert len(r.line("passthrough").fact_ids) == 2          # K-1 and return both kept in the trail
    dist = r.line("distribution:DIST-A")
    assert dist.included == D(40000) and len(dist.fact_ids) == 2   # extract + receipt, counted once
    assert {ld.by_id[i].filename for i in dist.fact_ids} == {"partnership_extract.pdf", "cash_activity.csv"}
    assert "$120,000 / $80,000 = 1.50x" in cashflow.bridge_text(r)


def test_duplicate_receipt_record_counts_once(build):
    _, r = pipeline.run_cash_flow(build("02_cash_flow", lambda s: s["receipts"].append(dict(RECEIPT))))
    assert r.status == "COMPLETE" and r.gross_inflow == D(220000) and r.coverage == D("1.50")
    assert "duplicated" in r.line("distribution:DIST-A").note
    assert len(r.line("distribution:DIST-A").fact_ids) == 3      # full trail preserved


def test_two_independent_equal_distributions_both_count(build):
    def mutate(spec):
        spec["k1"]["distributions"].append({"ref": "DIST-B", "date": "2025-11-30", "amount": "40000"})
        spec["k1"]["prior_year_distributions"] = "80000"   # DEMO-CF-2 caps at the prior-year level
        spec["receipts"].append({**RECEIPT, "date": "2025-11-30", "event_ref": "DIST-B"})
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.gross_inflow == D(260000) and r.available == D(160000) and r.coverage == D("2.00")


def test_wrong_taxpayer_is_not_used(build):
    def mutate(spec):
        spec["tax"]["taxpayer"] = "Someone Else (G-02)"
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.status == "INCOMPLETE" and r.coverage is None and r.available is None
    assert r.line("wages").observed is None                      # missing, never zero
    assert any("Wrong taxpayer" in h for h in r.holds)


def test_conflicting_receipt_holds_coverage(build):
    def mutate(spec):
        spec["receipts"][0]["amount"] = "45000.00"
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.status == "HOLD" and r.coverage is None
    assert r.line("distribution:DIST-A").status == "CONFLICT"
    assert r.provisional_subtotal == D(80000)                    # distribution not included while in conflict


@pytest.mark.parametrize("receipts", [[], None])
def test_missing_receipt_exposes_subtotal_but_suppresses_coverage(build, receipts):
    _, r = pipeline.run_cash_flow(build("02_cash_flow", lambda s: s.__setitem__("receipts", receipts)))
    assert r.status == "HOLD" and r.coverage is None and r.surplus is None
    assert r.provisional_subtotal == D(80000)
    assert r.line("distribution:DIST-A").status == "PENDING"
    assert "suppressed" in cashflow.bridge_text(r)


def test_app_test_scenario_removes_the_receipt_document():
    _, r = pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"], drop=("cash_activity.csv",))
    assert r.status == "HOLD" and r.coverage is None


def test_unmatched_receipt_is_pending(build):
    def mutate(spec):
        spec["receipts"].append({**RECEIPT, "event_ref": "DIST-Z", "amount": "9000.00"})
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.status == "HOLD"
    assert any(ln.status == "PENDING" and ln.observed == D(9000) and ln.included is None for ln in r.lines)


def test_missing_taxes_or_obligations_is_incomplete(build):
    ld = pipeline.load(pipeline.PACKAGES["cash-flow"])
    r = cashflow.run_cash_flow([f for f in ld.facts if f.field != "cash_taxes"])
    assert r.status == "INCOMPLETE" and r.coverage is None and r.line("taxes").observed is None
    _, r = pipeline.run_cash_flow(build("02_cash_flow", lambda s: s.__setitem__("obligations", None)))
    assert r.status == "INCOMPLETE" and r.debt_service is None and r.coverage is None


def test_zero_debt_service_is_undefined_not_infinite(build):
    def mutate(spec):
        for o in spec["obligations"]:
            o["annual_debt_service"] = "0.00"
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.status == "COVERAGE UNDEFINED" and r.coverage is None and r.available == D(120000)
    assert "N/A" in cashflow.bridge_text(r)


def test_other_obligor_debt_service_is_left_out(build):
    def mutate(spec):
        spec["obligations"].append({"obligor_id": "B-01", "obligation": "Property loan", "year": "2025",
                                    "annual_debt_service": "600000.00"})
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert r.debt_service == D(80000) and r.coverage == D("1.50")
    assert any(ln.status == "EXCLUDED" and ln.observed == D(600000) for ln in r.lines)


def test_mutated_wages_change_dependent_outputs(build):
    def mutate(spec):
        spec["tax"]["wages"] = "200000"
    _, r = pipeline.run_cash_flow(build("02_cash_flow", mutate))
    assert (r.gross_inflow, r.available, r.coverage, r.surplus) == (D(240000), D(140000), D("1.75"), D(60000))


def test_override_is_a_separate_field_with_reason_and_reviewer():
    ld = pipeline.load(pipeline.PACKAGES["cash-flow"])
    ov = Override(line_key="living", amount=D(70000), reason="Budget updated per analyst call", reviewer_id="rev-9")
    r = cashflow.run_cash_flow(ld.facts, overrides=[ov])
    ln = r.line("living")
    assert ln.observed == D(65000) and ln.override == ov and ln.included == D(-70000)
    assert r.available == D(115000) and r.coverage == D("1.43")
    assert "rev-9" in cashflow.export_csv(r, ld.facts)


@pytest.mark.parametrize("version", ["DEMO-CF-1", "DEMO-CF-3"])     # the retired policy and an unwritten one
def test_alternate_policy_needs_its_own_version(version):
    ld = pipeline.load(pipeline.PACKAGES["cash-flow"])
    with pytest.raises(ValueError, match="own version"):
        cashflow.run_cash_flow(ld.facts, policy_version=version)


def test_csv_export_has_status_rule_version_and_citations():
    ld, r = pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"])
    out = cashflow.export_csv(r, ld.facts)
    assert out.splitlines()[0].startswith("line,period,observed,included_in_bridge,treatment,status,rule_version")
    assert "DEMO-CF-2" in out and "cash_activity.csv, row 1" in out and "partnership_extract.pdf, page 1" in out
