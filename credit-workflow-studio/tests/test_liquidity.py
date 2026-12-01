from decimal import Decimal as D

import generate_packages as gen
from studio import liquidity, pipeline
from studio.liquidity import NOT_DOCUMENTED, PARTIAL, QUALIFIES, REVIEW


def row(res, alias):
    return next(r for r in res.rows if r.alias == alias)


def test_original_packet_totals():
    ld, r = pipeline.run_liquidity(pipeline.PACKAGES["liquidity"])
    assert (r.reported_total, r.documented_total, r.unresolved_total) == (D(830000), D(180000), D(650000))
    assert r.threshold == D(500000) and r.shortfall == D(320000) and r.headroom is None
    assert r.status == "VERIFICATION REQUIRED"
    assert row(r, "ACCT-1001").disposition == QUALIFIES
    trust = row(r, "ACCT-2002")
    assert trust.disposition == NOT_DOCUMENTED and trust.documented == 0
    # the treatment cites the explicit statement note, and every result names its facts and policy
    assert ld.by_id[trust.evidence["Account note"]].snippet == "Account note: Distributions require trustee approval."
    assert r.policy_version == "DEMO-LIQ-1" and set(r.supporting_fact_ids) <= set(ld.by_id)
    assert "not a conclusion about the guarantor's total wealth" in r.finding
    assert "approv" not in r.status.lower() and "denied" not in r.finding.lower()


def test_alternative_packet_totals():
    _, r = pipeline.run_liquidity(pipeline.PACKAGES["liquidity-alternative"])
    assert (r.reported_total, r.documented_total, r.unresolved_total) == (D(830000), D(560000), D(270000))
    assert r.shortfall is None and r.headroom == D(60000)
    trust = row(r, "ACCT-2002")
    assert trust.disposition == PARTIAL and trust.documented == D(380000) and trust.unresolved == D(270000)


def _auth(**kw):
    base = {"alias": "ACCT-2002", "amount": "380000", "date": "2025-12-15", "valid_through": "2026-03-31"}
    return lambda spec: spec.__setitem__("authorizations", [{**base, **kw}])


def test_authorization_for_unrelated_account_is_not_applied(build):
    _, r = pipeline.run_liquidity(build("04_liquidity_alternative", _auth(alias="ACCT-9999")))
    assert r.documented_total == D(180000) and r.shortfall == D(320000)
    assert row(r, "ACCT-2002").disposition == NOT_DOCUMENTED
    assert any("ACCT-9999" in x and "Not applied" in x for x in r.review_items)


def test_expired_authority_routes_to_review(build):
    _, r = pipeline.run_liquidity(build("04_liquidity_alternative", _auth(valid_through="2025-11-30")))
    assert row(r, "ACCT-2002").disposition == REVIEW and row(r, "ACCT-2002").documented == 0
    assert r.documented_total == D(180000) and "ANALYST REVIEW ITEMS OPEN" in r.status


def test_authorization_greater_than_balance_is_not_applied(build):
    _, r = pipeline.run_liquidity(build("04_liquidity_alternative", _auth(amount="700000")))
    trust = row(r, "ACCT-2002")
    assert trust.disposition == REVIEW and trust.documented == 0
    assert "exceeds the reported balance" in " ".join(trust.reasons)
    assert r.documented_total == D(180000)


def test_conflicting_authorizations_route_to_review(build):
    def two(spec):
        a = {"alias": "ACCT-2002", "date": "2025-12-15", "valid_through": "2026-03-31"}
        spec["authorizations"] = [{**a, "amount": "380000"}, {**a, "amount": "500000"}]
    _, r = pipeline.run_liquidity(build("04_liquidity_alternative", two))
    assert row(r, "ACCT-2002").disposition == REVIEW and r.documented_total == D(180000)


def test_duplicate_statement_digest_is_counted_once(build):
    dup = gen.statement_pdf(gen.default_spec()["statements"][0])
    _, r = pipeline.run_liquidity(build("01_liquidity", extra_files={"statement_copy.pdf": dup}))
    assert r.reported_total == D(830000) and r.documented_total == D(180000)
    assert len(r.rows) == 2
    assert any("Duplicate document digest" in x for x in r.review_items)


def test_unknown_note_language_routes_to_review(build):
    def mutate(spec):
        spec["statements"][0]["note"] = "Withdrawals subject to side agreement."
    _, r = pipeline.run_liquidity(build("01_liquidity", mutate))
    acct = row(r, "ACCT-1001")
    assert acct.disposition == REVIEW and acct.documented == 0
    assert "Unfamiliar account note language" in " ".join(acct.reasons)
    assert r.documented_total == 0 and r.shortfall == D(500000)


def test_title_containing_trust_decides_nothing(build):
    def mutate(spec):  # trust-titled owner, but the explicit note is the unrestricted wording
        spec["statements"][1]["note"] = "No restrictions on withdrawal."
    _, r = pipeline.run_liquidity(build("01_liquidity", mutate))
    trust = row(r, "ACCT-2002")
    # not auto-qualified (owner is not the guarantor) and not auto-restricted from the title: analyst review
    assert trust.disposition == REVIEW and "registered owner" in " ".join(trust.reasons)


def test_stale_statement_date_routes_to_review(build):
    def mutate(spec):
        spec["statements"][0]["date"] = "2025-09-30"
    _, r = pipeline.run_liquidity(build("01_liquidity", mutate))
    assert row(r, "ACCT-1001").disposition == REVIEW and r.documented_total == 0


def test_missing_terms_assert_no_totals_instead_of_zero(build):
    _, r = pipeline.run_liquidity(build("01_liquidity", lambda s: s.__setitem__("terms", None)))
    assert r.threshold is None and r.documented_total is None and r.shortfall is None
    assert r.status == "INCOMPLETE"


def test_mutated_balance_changes_dependent_outputs(build):
    def mutate(spec):
        spec["statements"][0]["balance"] = "250000"
    _, r = pipeline.run_liquidity(build("01_liquidity", mutate))
    assert (r.reported_total, r.documented_total, r.shortfall) == (D(900000), D(250000), D(250000))


def test_finding_export_has_references_and_requested_support():
    ld, r = pipeline.run_liquidity(pipeline.PACKAGES["liquidity"])
    action = {"created_at": "t", "reviewer": "analyst-1", "shortfall": "$320,000", "note": "",
              "action": "Requested proof; no additional documentation provided.",
              "quote": "Account note: Distributions require trustee approval."}
    md = liquidity.finding_markdown(r, ld.facts, [action])
    for needle in ("statement_acct_2002.pdf, page 1", "Distributions require trustee approval.",
                   "$320,000 evidence shortfall", "Trustee authorization for ACCT-2002",
                   "Requested proof; no additional documentation provided.", "not an approval or a denial"):
        assert needle in md
