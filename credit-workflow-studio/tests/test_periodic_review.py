import copy
import sqlite3
from decimal import Decimal as D

import pytest

from studio import pipeline, review
from studio.store import ApprovalBlocked, StaleParent

PKG = pipeline.PACKAGES["periodic-review"]


def rows(ver):
    return {r["key"]: r for r in ver["content"]["rows"]}


def ack_all(store, ver):
    for e in ver["content"]["exceptions"]:
        store.record_exception_action(ver["version_id"], e["exc_id"], True, "Request support by next review", "analyst-1")


def test_canonical_diff(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    r = rows(run.draft)
    assert (r["noi"]["prior"], r["noi"]["draft"], r["noi"]["change"]) == ("780000.00", "720000.00", "-60000.00")
    assert "$1,300,000 income - $580,000 expenses = $720,000" == r["noi"]["draft_text"]
    assert (r["debt_service"]["prior"], r["debt_service"]["draft"]) == ("600000.00", "600000.00")
    assert r["debt_service"]["status"] == "UNCHANGED AMOUNT, RE-EVIDENCED"
    assert len(r["debt_service"]["draft_fact_ids"]) == 12          # renewed evidence, not continuity
    assert (r["dscr"]["prior"], r["dscr"]["draft"], r["dscr"]["change"]) == ("1.30", "1.20", "-0.10")
    assert r["liquidity"]["draft"] == "180000.00" and "$650,000 unresolved" in r["liquidity"]["draft_text"]
    assert "shortfall $320,000" in r["liquidity"]["change_text"]
    assert "not proof of asset depletion" in r["liquidity"]["reason"]
    exc = {e["exc_id"] for e in run.draft["content"]["exceptions"]}
    assert exc == {"dscr_below_minimum", "liquidity_verification_shortfall"}
    assert run.draft["content"]["blocking_errors"] == []
    # prior and draft citations are independent sets pointing at different documents
    facts = run.draft["content"]["facts"]
    assert {facts[i]["filename"] for i in r["dscr"]["prior_fact_ids"]} == {"approved_review_2024.pdf"}
    assert "approved_review_2024.pdf" not in {facts[i]["filename"] for i in r["dscr"]["draft_fact_ids"]}


def test_personal_coverage_is_separate_and_newly_tested(store, sid):
    r = rows(pipeline.run_periodic_review(PKG, store, sid).draft)
    pc = r["personal_coverage"]
    assert pc["draft"] == "1.50" and pc["prior"] is None and pc["change"] is None
    assert pc["status"] == "NEWLY TESTED" and pc["prior_text"] == "Not tested"
    assert r["dscr"]["draft"] == "1.20"                             # separate rows, separate values
    assert not set(pc["draft_fact_ids"]) & set(r["dscr"]["draft_fact_ids"])


def test_missing_prior_field_is_newly_tested_not_zero():
    ld = pipeline.load(PKG)
    base = review.build_baseline(ld.packet, ld.facts)
    del base["fields"]["noi"]
    d = review.build_draft(ld.packet, ld.facts, [], base)
    assert d.row("noi").prior is None and d.row("noi").change is None
    assert d.row("noi").status == "NEWLY TESTED" and d.row("noi").draft == D(720000)


def test_carry_forwards_are_identified(store, sid):
    r = rows(pipeline.run_periodic_review(PKG, store, sid).draft)
    assert r["property_description"]["status"] == "CARRIED FORWARD, NOT RE-EVIDENCED"
    assert r["property_description"]["draft_fact_ids"] == []
    assert r["action_item_1"]["status"] == "CARRIED FORWARD, REQUIRES RECONFIRMATION"


def test_narrative_matches_the_numbers_in_the_table(store, sid):
    c = pipeline.run_periodic_review(PKG, store, sid).draft["content"]
    table = " ".join(f"{r['prior_text']} {r['draft_text']} {r['change_text']}" for r in c["rows"])
    table += " " + " ".join(e["detail"] for e in c["exceptions"])
    allowed = review.narrative_figures(table) | {"$60,000", "$370,000", "-0.10x"}
    used = review.narrative_figures(" ".join(c["narrative"]))
    assert used and used <= allowed
    text = " ".join(c["narrative"])
    assert "do not state a cause" in text and "not proof that assets were depleted" in text


def test_mutated_noi_flows_to_dscr_exception_and_narrative(build, store, sid):
    def mutate(spec):
        spec["opstmt"]["lines"][0] = ("income", "Base rent", "1250000.00")
    c = pipeline.run_periodic_review(build("03_periodic_review", mutate), store, sid).draft["content"]
    r = {x["key"]: x for x in c["rows"]}
    assert r["noi"]["draft"] == "820000.00" and r["noi"]["change"] == "40000.00" and r["dscr"]["draft"] == "1.36"
    assert "dscr_below_minimum" not in {e["exc_id"] for e in c["exceptions"]}
    assert "$820,000" in c["narrative"][0] and "higher than" in c["narrative"][0] and "1.36x" in c["narrative"][2]


def test_prior_version_is_immutable(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    before = store.get(run.baseline["version_id"])
    con = sqlite3.connect(store.path)
    with pytest.raises(sqlite3.DatabaseError, match="immutable"):
        con.execute("UPDATE reviews SET output_md='x' WHERE version_id=?", (before["version_id"],))
    with pytest.raises(sqlite3.DatabaseError, match="cannot be deleted"):
        con.execute("DELETE FROM reviews WHERE version_id=?", (before["version_id"],))
    con.close()
    ack_all(store, run.draft)
    store.approve(run.draft["version_id"], "reviewer-b", "ok", render=review.review_markdown)
    after = store.get(before["version_id"])
    assert after == before and "$780,000" in after["output_md"] and "1.30x" in after["output_md"]


def test_duplicate_import_reuses_baseline_and_draft(store, sid):
    a = pipeline.run_periodic_review(PKG, store, sid)
    b = pipeline.run_periodic_review(PKG, store, sid)
    assert (a.baseline_created, a.draft_created) == (True, True)
    assert (b.baseline_created, b.draft_created) == (False, False)
    assert a.baseline["version_id"] == b.baseline["version_id"] and a.draft["version_id"] == b.draft["version_id"]
    assert len(store.list_versions(sid, "B-01")) == 2


def test_sessions_are_isolated(store, sid):
    pipeline.run_periodic_review(PKG, store, sid)
    assert store.list_versions("another-session", "B-01") == []


def test_approval_needs_recorded_actions_then_keeps_exceptions_open(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    vid = run.draft["version_id"]
    with pytest.raises(ApprovalBlocked, match="acknowledgment"):
        store.approve(vid, "reviewer-b", "ok")
    ack_all(store, run.draft)
    v = store.approve(vid, "reviewer-b", "Exceptions documented", render=review.review_markdown)
    assert v["status"] == "approved" and v["reviewer_alias"] == "reviewer-b" and v["approved_at"]
    assert v["parent_version"] == run.baseline["version_id"] and v["packet_hash"] == run.draft["packet_hash"]
    assert v["policy_versions"] == review.POLICY_VERSIONS and store.head(sid, "B-01") == vid
    # the credit exceptions survive review approval
    assert len(v["content"]["exceptions"]) == 2
    assert v["output_md"].count("(OPEN)") == 2 and "does not authorize credit" in v["output_md"]
    assert "Follow-up: Request support by next review" in v["output_md"]
    meta = {k: v[k] for k in ("version_id", "parent_version", "status", "reviewer_alias", "approved_at", "reason")}
    diff = review.diff_json(v["content"], store.exception_actions(vid), meta)
    assert all(e["state"] == "open" and e["acknowledgment"] for e in diff["exceptions"])
    dscr = next(r for r in diff["rows"] if r["key"] == "dscr")
    assert dscr["absolute_change"] == "-0.10" and dscr["prior_citations"] and dscr["draft_citations"]
    # reopening after approval returns the approved version, and it accepts no further edits
    again = pipeline.run_periodic_review(PKG, store, sid)
    assert again.draft["version_id"] == vid and not again.draft_created
    with pytest.raises(ApprovalBlocked):
        store.record_exception_action(vid, "dscr_below_minimum", True, "late edit", "x")


def test_repeated_approval_is_idempotent(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    ack_all(store, run.draft)
    first = store.approve(run.draft["version_id"], "reviewer-b", "ok", render=review.review_markdown)
    second = store.approve(run.draft["version_id"], "someone-else", "different reason")
    assert second == first and len(store.list_versions(sid, "B-01")) == 2


def test_stale_concurrent_approval_is_rejected(build, store, sid):
    a = pipeline.run_periodic_review(PKG, store, sid)

    def mutate(spec):
        spec["opstmt"]["lines"][0] = ("income", "Base rent", "1160000.00")
    b = pipeline.run_periodic_review(build("03_periodic_review", mutate), store, sid)
    assert a.draft["version_id"] != b.draft["version_id"]
    assert a.draft["parent_version"] == b.draft["parent_version"]
    ack_all(store, a.draft)
    ack_all(store, b.draft)
    store.approve(a.draft["version_id"], "reviewer-b", "ok")
    with pytest.raises(StaleParent):
        store.approve(b.draft["version_id"], "reviewer-c", "ok")
    assert store.get(b.draft["version_id"])["status"] == "draft"      # the transaction rolled back
    assert store.head(sid, "B-01") == a.draft["version_id"]


def test_missing_schedule_blocks_ratio_and_approval(build, store, sid):
    run = pipeline.run_periodic_review(build("03_periodic_review", lambda s: s.__setitem__("debt", None)), store, sid)
    c = run.draft["content"]
    r = rows(run.draft)
    assert r["dscr"]["draft"] is None and r["dscr"]["status"] == "BLOCKED"
    assert r["debt_service"]["draft"] is None                       # missing, never zero
    assert any("debt schedule missing" in e for e in c["blocking_errors"])
    ack_all(store, run.draft)
    with pytest.raises(ApprovalBlocked, match="Blocking"):
        store.approve(run.draft["version_id"], "reviewer-b", "ok")


def test_mismatched_period_blocks_ratio_and_requests_matching_schedule(build, store, sid):
    def mutate(spec):
        spec["debt"]["months"] = [f"2024-{m:02d}" for m in range(7, 13)] + [f"2025-{m:02d}" for m in range(1, 7)]
    run = pipeline.run_periodic_review(build("03_periodic_review", mutate), store, sid)
    r = rows(run.draft)
    assert r["noi"]["draft"] == "720000.00" and r["debt_service"]["draft"] == "600000.00"
    assert r["dscr"]["draft"] is None and r["dscr"]["status"] == "BLOCKED"
    assert any("Request a debt schedule matching the T-12 period" in e for e in run.draft["content"]["blocking_errors"])
    assert "1.20x" not in " ".join(run.draft["content"]["narrative"])
    with pytest.raises(ApprovalBlocked):
        store.approve(run.draft["version_id"], "reviewer-b", "ok")


def test_mismatched_obligor_blocks_ratio(build, store, sid):
    run = pipeline.run_periodic_review(
        build("03_periodic_review", lambda s: s["debt"].__setitem__("obligor_id", "B-02")), store, sid)
    assert rows(run.draft)["dscr"]["status"] == "BLOCKED"


def test_reversal_adds_a_version_and_keeps_history(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    ack_all(store, run.draft)
    approved = store.approve(run.draft["version_id"], "reviewer-b", "ok", render=review.review_markdown)
    snapshot = copy.deepcopy(approved)
    rev = store.reverse(approved["version_id"], "reviewer-b", "Approved in error")
    assert rev["kind"] == "reversal" and rev["parent_version"] == approved["version_id"]
    assert store.get(approved["version_id"]) == snapshot              # reversed version untouched
    assert [v["kind"] for v in store.list_versions(sid, "B-01")] == ["baseline", "review", "reversal"]
    assert store.head(sid, "B-01") == rev["version_id"]
    # work after a reversal is a new version on the new head
    nxt = pipeline.run_periodic_review(PKG, store, sid)
    assert nxt.draft_created and nxt.draft["parent_version"] == rev["version_id"]
    assert nxt.draft["version_id"] != approved["version_id"]


def test_exports_are_versioned_and_cited(store, sid):
    run = pipeline.run_periodic_review(PKG, store, sid)
    md = run.draft["output_md"]
    assert "1.30x" in md and "1.20x" in md and "approved_review_2024.pdf p.1" in md
    assert "property_debt_schedule.csv row 12" in md and run.draft["packet_hash"] in md
