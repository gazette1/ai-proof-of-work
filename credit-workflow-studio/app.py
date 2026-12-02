"""Credit Workflow Studio: Streamlit entry point.  Run with: streamlit run app.py

Deep links: ?demo=liquidity | ?demo=cash-flow | ?demo=periodic-review | ?demo=acquisition
Optional: &run=1 runs the preselected example on load; &scenario=alternative
(liquidity), &scenario=no-receipt (cash flow), &compare=1 (periodic review),
&accept=1 (acquisition: accept the model's cited lease terms as analyst-1).
"""
from __future__ import annotations

import json
import uuid

import fitz  # PyMuPDF, used only to render the cited PDF page
import pandas as pd
import streamlit as st

from studio import EXTRACTION_MODE, acq_model, acquisition, cashflow, lease_ai, liquidity, pipeline, review
from studio.evidence import Fact, md_safe, ratio, usd
from studio.store import ApprovalBlocked, StaleParent, Store, default_db_path, rotate_if_large

st.set_page_config(page_title="Credit Workflow Studio", layout="wide")

DEMOS = {
    "liquidity": ("Liquidity", "Can the guarantor actually access the reported funds?",
                  "A statement can show an asset without showing access to it. Follow a reported trust "
                  "balance to a precise documentation request."),
    "cash-flow": ("Cash flow", "How much documented cash was available for personal debt service?",
                  "Follow a partnership distribution from a tax schedule into the cash-flow spread, "
                  "and see why two records of one payment count once."),
    "periodic-review": ("Periodic review", "What changed since the approved credit review?",
                        "Compare the current review with its approved predecessor, open the evidence behind "
                        "a coverage exception and record the reviewer's disposition."),
    "acquisition": ("Acquisition", "Is the asking price supported by the leases and the operating statement?",
                    "Reconcile a rent roll to its leases, normalize the T-12, size the loan from the term "
                    "sheet and see what one lease amendment does to price and proceeds."),
}
ss = st.session_state


T = md_safe  # document and reviewer text is escaped before it reaches Markdown


ss.setdefault("sid", uuid.uuid4().hex)
ss.setdefault("ran", set())
qp = st.query_params


@st.cache_resource
def get_store() -> Store:
    rotate_if_large(default_db_path())      # disposable demo history; keeps a public instance bounded
    return Store()


@st.cache_resource
def cached_load(path: str, drop: tuple[str, ...] = ()) -> pipeline.Loaded:
    return pipeline.load(path, drop)


def go(demo: str | None) -> None:
    qp.clear()
    if demo:
        qp["demo"] = demo
    st.rerun()


# ------------------------------------------------------------ evidence viewer

def render_page(data: bytes, page_no: int, snippet: str) -> bytes:
    with fitz.open(stream=data, filetype="pdf") as doc:
        page = doc[page_no - 1]
        for rect in page.search_for(snippet):
            page.add_highlight_annot(rect)
        return page.get_pixmap(dpi=110).tobytes("png")


@st.dialog("Source evidence", width="large")
def evidence_dialog(facts: list[Fact], ld: pipeline.Loaded, title: str) -> None:
    st.caption(title)
    f = facts[0]
    if len(facts) > 1:
        f = st.selectbox(f"{len(facts)} supporting records", facts,
                         format_func=lambda x: f"{x.locator()} | {x.field} | {x.display()}")
    left, right = st.columns([2, 3])
    with left:
        st.markdown("**Extracted value**")
        st.markdown(f"### {f.display()}")
        st.markdown("**Exact source text**" if f.validation != "unvalidated" else
                    "**Text the model cited (it does not state the override)**")
        st.code(f.snippet, language=None, wrap_lines=True)
        state = ("VALID: snippet found at the cited location" if f.validation == "valid" else
                 f"ANALYST OVERRIDE, NOT SOURCE-VALIDATED: {f.validation_note}" if f.validation == "unvalidated"
                 else f"FAILED: {f.validation_note}")
        st.dataframe(pd.DataFrame({"": {
            "Field": f.field, "Subject": f.subject, "Period": f.period or "", "Unit": f.unit,
            "Document": f.filename, "Location": f"page {f.page}" if f.page else f"record {f.row}",
            "Document SHA-256": f.doc_digest[:16] + "...", "Provenance": f.provenance,
            "Evidence validation": state}}), width="stretch")
    with right:
        doc = ld.packet.doc_by_digest(f.doc_digest)
        if doc is None:
            st.error("The source document is not in the loaded packet.")
        elif doc.kind == "pdf":
            st.image(render_page(doc.data, f.page, f.snippet),
                     caption=f"{doc.filename}, page {f.page}. The cited line is highlighted.")
        else:
            df = pd.DataFrame(doc.rows, index=range(1, len(doc.rows) + 1))
            df.index.name = "record"
            st.dataframe(df.style.apply(
                lambda r: ["background-color: #ffe98a; color: #000"] * len(r) if r.name == f.row else [""] * len(r),
                axis=1), width="stretch")
            st.caption(f"{doc.filename}. Record {f.row} is the cited row.")


def src(label: str, fact_ids: list[str], ld: pipeline.Loaded, key: str, title: str = "",
        extra: dict[str, Fact] | None = None) -> None:
    pool = {**(extra or {}), **ld.by_id}
    facts = [pool[i] for i in fact_ids if i in pool]
    if not facts:
        st.caption("No source")
    elif st.button(label, key=key, help="Open the source document at this value"):
        evidence_dialog(facts, ld, title or label)


def show_issues(ld: pipeline.Loaded) -> None:
    for i in ld.issues:
        (st.error if i.blocking else st.warning)(T(
            f"{'BLOCKING SOURCE VALIDATION ERROR' if i.blocking else 'UNSUPPORTED DOCUMENT'}: {i.message}"))


def run_gate(demo: str, package: str) -> bool:
    if qp.get("run") == "1":
        ss.ran.add(demo)
    if st.button("Run review", type="primary", key=f"run-{demo}"):
        ss.ran.add(demo)
    if demo not in ss.ran:
        st.info(f"Preselected synthetic example: {package}. Press Run review.")
        return False
    return True


# ------------------------------------------------------------------- landing

def page_home() -> None:
    st.title("Credit Workflow Studio")
    st.markdown("Commercial credit workflows with evidence behind every decision. "
                "Four demos on invented parties, documents and amounts.")
    cols = st.columns(len(DEMOS))
    for col, (slug, (name, question, blurb)) in zip(cols, DEMOS.items()):
        with col, st.container(border=True):
            st.caption(name.upper())
            st.subheader(question)
            st.write(blurb)
            if st.button(f"Open {name.lower()} demo", key=f"home-{slug}", type="primary"):
                go(slug)
            st.caption(f"Deep link: ?demo={slug}")
    st.divider()
    st.caption(f"{EXTRACTION_MODE} No credentials, uploads or paid inference are needed. "
               "The synthetic case is independent of any real transaction. The acquisition demo also "
               "replays one recorded model run on a prose lease; it is labelled where it appears.")


# ----------------------------------------------------------------- liquidity

LIQ_ACTIONS = ["Requested proof; no additional documentation provided.",
               "Requested proof; awaiting response.",
               "Support received; rerun the review with the new document."]


def page_liquidity() -> None:
    st.title(DEMOS["liquidity"][1])
    options = {"Original packet (01_liquidity.zip)": "liquidity",
               "Alternative: a separate fictional counterfactual with a trustee authorization "
               "(04_liquidity_alternative.zip)": "liquidity-alternative"}
    idx = 1 if qp.get("scenario") == "alternative" else 0
    choice = st.radio("Scenario", list(options), index=idx)
    scen = options[choice]
    path = pipeline.PACKAGES[scen]
    if not run_gate("liquidity", path.name):
        return
    ld = cached_load(str(path))
    res = pipeline.liquidity_result(ld)
    show_issues(ld)
    if scen == "liquidity-alternative":
        st.info("COUNTERFACTUAL SCENARIO. This packet adds a synthetic trustee authorization. "
                "It is a separate fictional case, not an update to the original packet.")

    st.subheader("1. Loan term")
    c = st.columns(4)
    c[0].metric("Liquidity threshold", usd(res.threshold))
    with c[0]:
        src("Open threshold source", [res.term_evidence.get("Threshold", "")], ld, "liq-thr")
    c[1].metric("Test date", str(res.test_date or "not read"))
    with c[1]:
        src("Open test date source", [res.term_evidence.get("Test date", "")], ld, "liq-date")
    c[2].metric("Guarantor", res.guarantor or "not read")
    with c[2]:
        src("Open guarantor source", [res.term_evidence.get("Guarantor", "")], ld, "liq-g")
    c[3].metric("Policy", res.policy_version)
    with c[3]:
        src("Open eligibility rules", [v for k, v in res.term_evidence.items() if k.startswith("Eligibility")],
            ld, "liq-elig", "Eligibility rules in the facility terms")

    st.subheader("2. Accounts")
    m = st.columns(4)
    m[0].metric("Reported total", usd(res.reported_total))
    with m[0]:
        src(f"Open the balances behind {usd(res.reported_total)}",
            [r.evidence["Balance"] for r in res.rows if "Balance" in r.evidence], ld, "liq-total",
            "Statement balances that make up the reported total")
    m[1].metric("Documented accessible", usd(res.documented_total))
    m[2].metric("Unverified portion", usd(res.unresolved_total))
    if res.shortfall:
        m[3].metric("Evidence shortfall vs threshold", usd(res.shortfall))
    elif res.headroom is None:
        m[3].metric("Threshold result", "NOT ASSERTED")
    else:
        m[3].metric("Documented above threshold", usd(res.headroom))

    w = [2.2, 1.2, 1.4, 1.2, 2, 3.2]
    head = st.columns(w)
    for col, t in zip(head, ["Account", "Reported", "Documented accessible", "Unresolved", "Disposition",
                             "Evidence (click to open source)"]):
        col.markdown(f"**{t}**")
    for r in res.rows:
        with st.container(border=True):
            c = st.columns(w)
            c[0].markdown(f"**{r.alias}**  \nOwner: {r.owner or 'not read'}  \nBeneficiary: {r.beneficiary or 'not read'}")
            c[1].write(usd(r.reported))
            c[2].write(usd(r.documented))
            c[3].write(usd(r.unresolved))
            c[4].markdown(f"**{r.disposition}**")
            with c[5]:
                bcols = st.columns(2)
                for i, (label, fid) in enumerate(r.evidence.items()):
                    with bcols[i % 2]:
                        src(label, [fid], ld, f"liq-{r.alias}-{label}", f"{r.alias}: {label}")
            st.caption(T("Account treatment: " + " ".join(r.reasons)))

    st.subheader("3. Aggregate finding")
    st.markdown(f"**STATUS: {res.status}**")
    (st.success if res.headroom is not None and not res.review_items else st.warning)(T(res.finding))
    st.caption("Qualification of an account and sufficiency of evidence for the aggregate threshold are separate "
               "questions. This page does not approve or deny a loan.")
    if res.review_items:
        st.markdown("**Analyst review items**")
        for x in res.review_items:
            st.markdown(T(f"- {x}"))
    st.markdown("**Requested support and next actions**")
    for x in res.next_actions:
        st.markdown(T(f"- {x}"))

    st.subheader("4. Analyst action")
    store = get_store()
    quote_fact = next((ld.by_id[r.evidence["Account note"]] for r in res.rows
                       if r.requested_support and "Account note" in r.evidence), None)
    with st.form("liq-action"):
        action = st.selectbox("Action", LIQ_ACTIONS)
        reviewer = st.text_input("Reviewer alias", "analyst-1", max_chars=30)
        note = st.text_input("Reviewer note", max_chars=300)
        if st.form_submit_button("Record action"):
            store.record_liquidity_action(
                ss.sid, scen, action, usd(res.shortfall) if res.shortfall else "none",
                quote_fact.snippet if quote_fact else "none", note, reviewer or "anonymous")
    actions = store.liquidity_actions(ss.sid, scen)
    if actions:
        st.dataframe(pd.DataFrame(actions)[["created_at", "reviewer", "action", "shortfall", "quote", "note"]],
                     hide_index=True, width="stretch")
        st.caption("The shortfall and the quoted source line are preserved as they stood when the action was recorded.")
    else:
        st.caption("No analyst action recorded in this session.")
    st.download_button("Export one-page analyst finding (Markdown)",
                       liquidity.finding_markdown(res, ld.facts, actions),
                       file_name=f"liquidity_finding_{scen}.md", mime="text/markdown")


# ----------------------------------------------------------------- cash flow

def page_cash_flow() -> None:
    st.title(DEMOS["cash-flow"][1])
    options = {"Baseline packet (02_cash_flow.zip)": (),
               "Test scenario: cash activity record removed, to demonstrate the hold": ("cash_activity.csv",)}
    idx = 1 if qp.get("scenario") == "no-receipt" else 0
    drop = options[st.radio("Scenario", list(options), index=idx)]
    path = pipeline.PACKAGES["cash-flow"]
    if not run_gate("cash-flow", path.name):
        return
    ld = cached_load(str(path), drop)
    res = pipeline.cash_flow_result(ld)
    show_issues(ld)
    if drop:
        st.info("TEST SCENARIO. cash_activity.csv is withheld from the packet. The fixture ZIP is unchanged.")
    st.caption(f"Scope: guarantor {res.subject}, calendar year {res.period}. Policy {res.policy_version}, "
               "a fictional teaching policy.")
    st.caption(T(cashflow.RECURRENCE_RULE + " A matched receipt shows the cash arrived; the character line and "
                 "the prior-year amount are the evidence for counting it."))

    st.subheader("1. Spread")
    st.dataframe(pd.DataFrame([{
        "Line": ln.label, res.period: usd(ln.observed) if ln.observed is not None else "MISSING",
        "In bridge": usd(ln.included) if ln.included is not None else "not included",
        "Treatment": ln.treatment, "Status": ln.status} for ln in res.lines]),
        hide_index=True, width="stretch")

    st.subheader("2. Arithmetic bridge and coverage")
    st.markdown(f"**STATUS: {res.status}**")
    c = st.columns(4)
    if res.status == "COMPLETE":
        c[0].metric("Gross cash inflow", usd(res.gross_inflow))
        c[1].metric("Available before debt service (numerator)", usd(res.available))
        c[2].metric("Personal debt service (denominator)", usd(res.debt_service))
        c[3].metric("Personal coverage", ratio(res.coverage))
        st.success(T(cashflow.bridge_text(res)))
    else:
        if res.provisional_subtotal is not None:
            c[0].metric("Provisional subtotal", usd(res.provisional_subtotal))
        elif res.available is not None:
            c[0].metric("Available before debt service", usd(res.available))
        c[2].metric("Personal debt service (denominator)", usd(res.debt_service))
        c[3].metric("Personal coverage", "N/A" if res.status == "COVERAGE UNDEFINED" else "SUPPRESSED")
        st.warning(T(cashflow.bridge_text(res)))
    for h in res.holds:
        st.markdown(T(f"- HOLD: {h}"))
    for x in res.disclosures:
        st.markdown(T(f"- DISCLOSED, NOT COUNTED: {x}"))
    st.markdown("**Next actions**")
    for x in res.next_actions:
        st.markdown(T(f"- {x}"))
    st.caption("Borrower property debt service belongs to another obligor and is not part of this calculation.")

    st.subheader("3. Source records by line")
    for ln in res.lines:
        with st.expander(f"{ln.label}: {usd(ln.observed) if ln.observed is not None else 'MISSING'} "
                         f"| {ln.treatment} | {ln.status}"):
            if ln.note:
                st.write(T(ln.note))
            if not ln.fact_ids:
                st.caption("No supporting record in the packet.")
            for j, fid in enumerate(ln.fact_ids):
                f = ld.by_id[fid]
                src(f"{f.locator()}: {f.display()}", [fid], ld, f"cf-{ln.key}-{j}", f"{ln.label}: {f.filename}")
            if ln.key.startswith("distribution:"):
                st.markdown("**Recurrence test evidence (character and prior-year amount)**")
                if not ln.recurrence_fact_ids:
                    st.caption("No character or prior-year line was read for this distribution.")
                for j, fid in enumerate(ln.recurrence_fact_ids):
                    f = ld.by_id[fid]
                    src(f"{f.locator()}: {f.display()}", [fid], ld, f"cf-rec-{ln.key}-{j}",
                        f"{ln.label}: recurrence test, {f.filename}")
    st.download_button("Export line items (CSV)", cashflow.export_csv(res, ld.facts),
                       file_name="cash_flow_lines.csv", mime="text/csv")


# ----------------------------------------------------------- periodic review

def page_periodic() -> None:
    st.title(DEMOS["periodic-review"][1])
    path = pipeline.PACKAGES["periodic-review"]
    if not run_gate("periodic-review", path.name):
        return
    store = get_store()
    ld = cached_load(str(path))
    run = pipeline.run_periodic_review(path, store, ss.sid, loaded=ld)
    show_issues(ld)
    if run.error:
        st.error(run.error)
        return
    ver, base = run.draft, run.baseline
    content = ver["content"]
    stored = {k: Fact.model_validate(v) for k, v in {**base["content"]["facts"], **content["facts"]}.items()}
    is_draft = ver["status"] == "draft"
    st.caption(
        f"Baseline {base['label']} {'imported' if run.baseline_created else 'already stored; not re-imported'}. "
        f"Current version {ver['label']} {'created' if run.draft_created else 'reused'} "
        f"(packet {content['packet_hash'][:12]}, parent {ver['parent_version']}). "
        "The prior review is a comparison baseline, not current evidence.")
    st.caption(T(f"Borrower {content.get('borrower_id') or base['loan_id']}. "
                 f"Loan {content.get('loan_ref') or 'not identified on the approved review'}. The debt schedule "
                 "and facility terms must name this loan."))

    if qp.get("compare") == "1":
        ss["compare"] = True
    if st.button("Compare with prior", type="primary"):
        ss["compare"] = True
    if not ss.get("compare"):
        st.info("Draft built from the new period's documents. Press Compare with prior.")
        return

    st.subheader(f"1. {content['prior_period']} approved vs {content['period']} draft")
    w = [2, 1.6, 2.6, 2, 1.8, 1.3, 1.3]
    head = st.columns(w)
    for col, t in zip(head, ["Measure", "Prior approved", "Draft", "Absolute change", "Status",
                             "Prior source", "Draft source"]):
        col.markdown(f"**{t}**")
    for r in content["rows"]:
        with st.container(border=True):
            c = st.columns(w)
            c[0].markdown(f"**{r['label']}**")
            c[1].write(T(r["prior_text"]))
            c[2].write(T(r["draft_text"]))
            c[3].write(T(r["change_text"]))
            c[4].markdown(f"**{r['status']}**")
            with c[5]:
                src("Open prior", r["prior_fact_ids"], ld, f"pr-p-{r['key']}",
                    f"{r['label']}: approved {content['prior_period']} review", stored)
            with c[6]:
                src("Open draft", r["draft_fact_ids"], ld, f"pr-d-{r['key']}",
                    f"{r['label']}: {content['period']} evidence", stored)
            if r["reason"]:
                st.caption(T(f"Change reason: {r['reason']}"))
    st.caption("Property DSCR and guarantor personal coverage are separate measures with separate obligors.")

    st.subheader("2. Narrative (generated from the rows above)")
    for s in content["narrative"]:
        st.write(T(s))

    if content["blocking_errors"]:
        st.subheader("Blocking source-validation errors")
        for e in content["blocking_errors"]:
            st.error(T(f"BLOCKING: {e}"))

    st.subheader("3. Material exceptions")
    actions = {a["exc_id"]: a for a in store.exception_actions(ver["version_id"])}
    if not content["exceptions"]:
        st.write("None.")
    for e in content["exceptions"]:
        with st.container(border=True):
            a = actions.get(e["exc_id"])
            st.markdown(f"**OPEN EXCEPTION: {e['label']}**")
            st.write(T(e["detail"]))
            if a:
                st.markdown(T(f"ACKNOWLEDGED by {a['analyst']} at {a['created_at']}. Follow-up: {a['follow_up']}"))
            if is_draft:
                with st.form(f"exc-{e['exc_id']}"):
                    ack = st.checkbox("I acknowledge this exception", value=bool(a and a["acknowledged"]))
                    follow = st.text_input("Follow-up", a["follow_up"] if a else "", max_chars=300)
                    analyst = st.text_input("Analyst alias", a["analyst"] if a else "analyst-1", max_chars=30)
                    if st.form_submit_button("Record acknowledgment and follow-up"):
                        if not (ack and follow.strip()):
                            st.error("Tick the acknowledgment and enter a follow-up.")
                        else:
                            store.record_exception_action(ver["version_id"], e["exc_id"], ack, follow,
                                                          analyst or "anonymous", session_id=ss.sid)
                            st.rerun()

    st.subheader("4. Review approval")
    st.caption("Approving records a review that documents open exceptions. It does not clear the credit "
               "exceptions and does not authorize credit.")
    if is_draft:
        with st.form("approve"):
            alias = st.text_input("Reviewer alias", "reviewer-b", max_chars=30)
            reason = st.text_input("Reason", "Review complete; exceptions documented with follow-ups.", max_chars=300)
            if st.form_submit_button("Approve review documenting open exceptions", type="primary"):
                try:
                    store.approve(ver["version_id"], alias, reason, render=review.review_markdown,
                                  session_id=ss.sid)
                    st.rerun()
                except (ApprovalBlocked, StaleParent) as exc:
                    st.error(T(f"NOT APPROVED: {exc}"))
    else:
        st.success(T(f"APPROVED by {ver['reviewer_alias']} at {ver['approved_at']}. Reason: {ver['reason']} "
                     f"Exceptions remain OPEN: {len(content['exceptions'])}."))
        with st.form("reverse"):
            st.markdown("**Reverse this approval** (adds a new version; history is kept)")
            alias = st.text_input("Reviewer alias", "reviewer-b", max_chars=30)
            reason = st.text_input("Reason for reversal", max_chars=300)
            if st.form_submit_button("Record reversal as a new version"):
                try:
                    store.reverse(ver["version_id"], alias, reason, session_id=ss.sid)
                    st.rerun()
                except (ApprovalBlocked, StaleParent) as exc:
                    st.error(f"NOT REVERSED: {exc}")

    st.subheader("5. Versions and exports")
    versions = store.list_versions(ss.sid, base["loan_id"])
    head_id = store.head(ss.sid, base["loan_id"])
    tabs = st.tabs([v["label"] + (" [current]" if v["version_id"] == head_id else "") for v in versions])
    for tab, v in zip(tabs, versions):
        with tab:
            st.caption(f"Version {v['version_id']} | parent {v['parent_version']} | packet/source hash "
                       f"{v['packet_hash'][:16]} | policies {v['policy_versions']} | created {v['created_at']} | "
                       f"approved {v['approved_at']} by {v['reviewer_alias']}")
            with st.container(border=True):
                st.markdown(T(v["output_md"]))
            meta = {**{k: v[k] for k in ("version_id", "parent_version", "status", "reviewer_alias",
                                         "approved_at", "reason")}, "label": f"v{v['seq']}"}
            d1, d2 = st.columns(2)
            d1.download_button("Export this version (Markdown)", v["output_md"],
                               file_name=f"review_{v['period']}_v{v['seq']}.md", mime="text/markdown",
                               key=f"md-{v['version_id']}")
            if v["kind"] == "review":
                acts = store.exception_actions(v["version_id"])
                d2.download_button("Export machine-readable diff (JSON)",
                                   json.dumps(review.diff_json(v["content"], acts, meta), indent=2),
                                   file_name=f"review_diff_{v['period']}_v{v['seq']}.json",
                                   mime="application/json", key=f"js-{v['version_id']}")


# --------------------------------------------------------------- acquisition

ACQUISITION_MODE = ("Rules-based extraction of the structured documents. One prose lease and its amendment are "
                    "read by a language model: a recorded live run is replayed, every quote is checked against "
                    "the page, and an analyst accepts or corrects each term. All calculations are plain code.")


@st.cache_resource
def cached_acquisition() -> acquisition.Loaded:
    return acquisition.load()


def money0(v) -> str:
    return "n/a" if v is None else f"${float(v):,.0f}"


def page_acquisition() -> None:
    st.title(DEMOS["acquisition"][1])
    if not run_gate("acquisition", acquisition.PACKAGE.name):
        return
    ld = cached_acquisition()
    show_issues(ld)
    replay = lease_ai.load_recording(ld.packet)
    gov = lease_ai.resolve(replay.proposals, ld.packet) if replay.ok else lease_ai.Governing(holds=[replay.reason])
    model_facts = {p.fact.fact_id: p.fact for p in replay.proposals if p.fact}
    store, phash = get_store(), ld.packet.packet_hash

    def record(new: list[lease_ai.Decision]) -> None:
        for d in new:
            f = gov.facts.get(d.field)
            store.record_lease_decision(ss.sid, phash, d.model_dump(), f.display() if f else "")

    def load_events() -> list[lease_ai.Decision]:
        return [lease_ai.Decision(field=r["field"], action=r["action"], reviewer=r["reviewer"], value=r["value"],
                                  reason=r["reason"], at=r["created_at"])
                for r in store.lease_decisions(ss.sid, phash)]

    events = load_events()
    if qp.get("accept") == "1" and not events and not gov.holds:
        record(lease_ai.accept_all(gov, lease_ai.AUTO))       # labelled as not analyst reviewed
        events = load_events()
    decisions = lease_ai.effective(events)
    accepted, open_notes = lease_ai.apply_decisions(gov, events, ld.packet)
    a = acquisition.Assumptions(**ss.get("acq_assumptions", {}))
    res = acquisition.run_acquisition(ld, {"100": accepted} if accepted else None, a)
    facts = {**ld.by_id, **model_facts, **({f.fact_id: f for f in accepted.facts.values()} if accepted else {})}

    # ---- 1. decision first
    st.subheader("1. Decision summary")
    if res.status == "COMPLETE":
        st.markdown(f"**Recommendation for committee: {res.recommendation}**")
        m = st.columns(4)
        m[0].metric("Seller in-place NOI", money0(res.om_noi))
        m[1].metric("Underwritten NOI", money0(res.normalized_noi),
                    delta=f"{float(res.normalized_noi - res.om_noi):,.0f} vs seller")
        m[2].metric("Price at the target cap rate", money0(res.supportable_price),
                    delta=f"{float(res.supportable_price - res.asking_price):,.0f} vs ask")
        m[3].metric("Loan at the asking price", money0(res.underwritten.loan),
                    delta=f"{-float(res.proceeds_lost):,.0f} vs seller NOI")
        for line in res.rationale:
            st.markdown(f"- {T(line)}")
        st.markdown("**Conditions**")
        for line in res.conditions:
            st.markdown(f"- {T(line)}")
    else:
        st.warning(T(f"STATUS: {res.status}. {' '.join(res.rationale)}"))
        for h in res.holds:
            st.markdown(f"- {T(h)}")
        if res.as_marketed:
            st.caption(T(f"As marketed, on the seller's NOI of {money0(res.om_noi)}: loan "
                         f"{money0(res.as_marketed.loan)}, limited by {res.as_marketed.binding}. "
                         "Not underwritten."))
    st.caption("This page frames a decision for an investment committee under a fictional teaching policy "
               f"({res.policy_version}). It does not approve a purchase or a loan.")

    # ---- 2. the prose lease: model proposal, checks, analyst decision
    st.subheader("2. Suite 100 lease and amendment (model-assisted abstraction)")
    if not replay.ok:
        st.error(T(replay.reason))
    else:
        st.info(T(f"CACHED REPLAY of a live model run. Model {replay.model}, prompt {replay.prompt_version}, "
                  f"recorded {replay.recorded_at}, {replay.latency_s}s, {replay.usage.get('input_tokens')} "
                  f"input and {replay.usage.get('output_tokens')} output tokens, about ${replay.cost_usd}. "
                  "No model is called when this page loads."))
        st.caption(T(f"{sum(p.status == 'found' for p in replay.proposals)} terms passed the citation checks, "
                     f"{sum(p.status == 'not_stated' for p in replay.proposals)} were reported as not stated, "
                     f"{sum(p.status == 'rejected' for p in replay.proposals)} were rejected. A term is rejected "
                     "when its quote is not on the cited page or its value is not in its quote."))
        for h in gov.holds:
            st.error(T(h))
        if gov.changed:
            st.markdown("**What the amendment changes.** The amendment is dated after the lease and says it "
                        "controls, so its terms govern. That rule is applied in code, not by the model.")
            for i, c in enumerate(gov.changed):
                c1, c2, c3, c4, c5 = st.columns([2.2, 2.2, 3.2, 1.3, 1.3])
                c1.markdown(f"**{c['label']}**")
                c2.markdown(T(f"Lease: {c['lease']}"))
                c3.markdown(T(f"Amendment: {c['amendment']}"))
                with c4:
                    src("Lease", [c["lease_fact"]], ld, f"acq-chl-{i}", extra=model_facts)
                with c5:
                    src("Amendment", [c["amendment_fact"]], ld, f"acq-cha-{i}", extra=model_facts)
        with st.expander("Review each governing term: accept or correct", expanded=accepted is None):
            reviewer = st.text_input("Reviewer alias", value="analyst-1", key="acq-reviewer", max_chars=40)
            if st.button("Accept every term that passed the citation checks", key="acq-accept-all",
                         disabled=bool(gov.holds) or not reviewer.strip()):
                record(lease_ai.accept_all(gov, reviewer.strip(), events))      # never replaces a correction
                st.rerun()
            for field, f in gov.facts.items():
                d = decisions.get(field)
                c1, c2, c3, c4 = st.columns([2.4, 3.4, 2.6, 1.4])
                c1.markdown(f"**{lease_ai.LABELS[field]}**")
                shown = accepted.facts[field].display() if accepted and field in accepted.facts else f.display()
                c2.markdown(T(shown))
                c3.caption(T("No decision" if d is None else f"Accepted by {d.reviewer}" if d.action == "accept"
                             else f"OVERRIDE by {d.reviewer} to {d.value}: {d.reason}. Not source-validated."))
                with c4:
                    src("Source", [f.fact_id], ld, f"acq-term-{field}", extra=model_facts)
            for field, info in gov.unresolved.items():
                d = decisions.get(field)
                st.warning(T(f"UNRESOLVED. {info['why']} "
                             + ("No decision yet. Supply the value below or confirm it is not stated."
                                if d is None or d.action == "accept" else
                                f"Confirmed not stated by {d.reviewer}." if d.action == "not_stated" else
                                f"Supplied by {d.reviewer}: {d.value} ({d.reason}). Not source-validated.")))
            st.markdown("**Correct or supply a term.** The entry is an attributed override. It keeps the model's "
                        "proposal on record, is marked as not source-validated wherever it appears, and reruns "
                        "every figure on this page.")
            k1, k2, k3 = st.columns([2, 2, 3])
            choices = list(gov.unresolved) + list(gov.facts)
            field = k1.selectbox("Term", choices, format_func=lambda k: lease_ai.LABELS[k],
                                 key="acq-fix-field") if choices else None
            value = k2.text_input("Corrected value (dates YYYY-MM-DD, amounts as plain numbers)",
                                  key="acq-fix-value", max_chars=80)
            reason = k3.text_input("Reason", key="acq-fix-reason", max_chars=200)
            if st.button("Record correction", key="acq-fix", disabled=field is None):
                d = lease_ai.Decision(field=field, action="correct", reviewer=reviewer.strip(), value=value,
                                      reason=reason)
                readable = lease_ai._parse(lease_ai.FIELDS[field][0], value) is not None
                if not (reviewer.strip() and reason.strip() and readable):
                    st.error("A correction needs a reviewer alias, a readable value and a reason.")
                else:
                    record([d])
                    st.rerun()
            if field in gov.unresolved and st.button("Confirm the document does not state this term",
                                                     key="acq-not-stated", disabled=not reviewer.strip()):
                record([lease_ai.Decision(field=field, action="not_stated", reviewer=reviewer.strip())])
                st.rerun()
            if open_notes and not gov.holds:
                st.caption(T("Open: " + " ".join(open_notes[:4]) + (" ..." if len(open_notes) > 4 else "")))
        with st.expander(f"Decision history ({len(events)} recorded; append-only)"):
            for line in lease_ai.history(gov, events) or ["No decisions recorded in this session."]:
                st.markdown(T(line))
            st.caption("Stored per session in the demo database. A later decision supersedes an earlier one; "
                       "nothing is edited or removed.")
        with st.expander("Terms the model reported as not stated, and rejected proposals"):
            rows = [{"Document": p.filename, "Term": lease_ai.LABELS.get(p.field, p.field), "Result": p.status,
                     "Note": p.note} for p in replay.proposals if p.status != "found"]
            st.dataframe(pd.DataFrame(rows), width="stretch", hide_index=True)

    # ---- 3. rent roll against leases
    st.subheader("3. Rent roll against the leases")
    for r in res.suites:
        with st.container(border=True):
            c = st.columns([0.8, 2.6, 1, 1.5, 1.5, 1.4, 1.4, 1.6])
            c[0].markdown(f"**{r.suite}**")
            c[1].markdown(T(r.tenant))
            c[2].markdown(f"{float(r.sf or 0):,.0f} SF")
            c[3].markdown(T(f"Rent roll {usd(r.rr_monthly)}/mo"))
            c[4].markdown(T(f"Lease {usd(r.lease_monthly)}/mo" if r.lease_monthly is not None else "Lease: none"))
            c[5].markdown(T(f"RR end {r.rr_end or ''}"))
            c[6].markdown(T(f"Lease end {r.lease_end or ''}"))
            c[7].markdown(f"**{r.status}**")
            if r.differences:
                st.caption(T(" ".join(r.differences)))
            if r.status != "VACANT":
                b = st.columns(max(len(r.evidence), 1) + 2)
                for i, (label, fid) in enumerate(r.evidence.items()):
                    with b[i]:
                        short = {"Lease area": "Area", "Lease rent per SF": "Rent / SF", "Lease monthly rent": "Monthly",
                                 "Lease expiration": "Expiry", "Termination right": "Termination",
                                 "Rent abatement": "Abatement"}.get(label, label)
                        src(short, [fid], ld, f"acq-rr-{r.suite}-{i}", title=label, extra=facts)
                st.caption(T(f"Lease source: {r.lease_source}"))
    with st.expander("Document tie-outs"):
        st.dataframe(pd.DataFrame(res.checks), width="stretch", hide_index=True)

    if res.status != "COMPLETE":
        return

    # ---- 4. bridge
    st.subheader("4. Seller NOI to underwritten NOI")
    rows = [{"Step": "Seller in-place NOI", "Amount": usd(res.om_noi), "Basis": "Offering memorandum"}]
    rows += [{"Step": s.label, "Amount": usd(s.amount), "Basis": s.reason} for s in res.bridge]
    rows.append({"Step": "Underwritten NOI", "Amount": usd(res.normalized_noi), "Basis": "Year 1"})
    st.dataframe(pd.DataFrame(rows), width="stretch", hide_index=True)
    b = st.columns(4)
    with b[0]:
        src("Seller NOI source", [res.term_evidence.get("OM in-place NOI", "")], ld, "acq-om")
    for i, s in enumerate([s for s in res.bridge if s.fact_ids][:3], 1):
        with b[i]:
            src(f"Sources: {s.label[:30]}", s.fact_ids, ld, f"acq-br-{i}", extra=facts)

    # ---- 5. loan
    st.subheader("5. Loan sizing at the asking price")
    u, m = res.underwritten, res.as_marketed
    pc = acquisition.pct
    st.dataframe(pd.DataFrame({
        "": ["NOI", "Net cash flow after reserves", "Loan by maximum loan to price", "Loan by minimum DSCR",
             "Loan by minimum debt yield", "Loan", "Binding test", "Loan to price", "DSCR"],
        "Seller NOI": [usd(m.noi), usd(m.ncf), usd(m.by_ltv), usd(m.by_dscr), usd(m.by_debt_yield), usd(m.loan),
                       m.binding, pc(m.ltv, 1), f"{m.dscr}x"],
        "Underwritten": [usd(u.noi), usd(u.ncf), usd(u.by_ltv), usd(u.by_dscr), usd(u.by_debt_yield), usd(u.loan),
                         u.binding, pc(u.ltv, 1), f"{u.dscr}x"]}), width="stretch", hide_index=True)
    src("Term sheet sources", [v for k, v in res.term_evidence.items()
                               if k not in ("Asking price", "OM in-place NOI", "OM stated cap rate",
                                            "Rentable area")], ld, "acq-ts")

    # ---- 6. returns, sensitivity, stress
    st.subheader("6. Returns, sensitivity and tenant stress")
    x, y = res.returns_at_ask, res.returns_at_supportable
    st.dataframe(pd.DataFrame({
        "": ["Price", "Loan", "Equity", "Going-in cap rate", "Year-1 cash on cash", "Average cash on cash",
             "Unlevered IRR", "Levered IRR", "Equity multiple"],
        "At the asking price": [money0(x.price), money0(x.loan), money0(x.equity), pc(x.going_in_cap),
                                pc(x.year1_cash_on_cash), pc(x.avg_cash_on_cash), pc(x.unlevered_irr),
                                pc(x.levered_irr), f"{x.equity_multiple:.2f}x"],
        "At the supportable price": [money0(y.price), money0(y.loan), money0(y.equity), pc(y.going_in_cap),
                                     pc(y.year1_cash_on_cash), pc(y.avg_cash_on_cash), pc(y.unlevered_irr),
                                     pc(y.levered_irr), f"{y.equity_multiple:.2f}x"]}),
        width="stretch", hide_index=True)
    sens = res.sensitivity
    grid = pd.DataFrame([[pc(v, 1) for v in row] for row in sens["levered_irr"]],
                        index=[money0(p) for p in sens["prices"]],
                        columns=[f"Exit cap {pc(c)}" for c in sens["exit_caps"]])
    grid.index.name = "Purchase price"
    st.markdown("**Levered IRR by purchase price and exit cap rate**")
    st.dataframe(grid, width="stretch")
    if res.stress:
        z = res.stress
        st.error(T(f"TENANT STRESS: if Suite {z['suite']} uses its termination right on {z['termination_date']}, "
                   f"year-{z['year']} DSCR on the sized loan falls from {z['base_dscr']:.2f}x to "
                   f"{z['stressed_dscr']:.2f}x with the space vacant. The suite is "
                   f"{pc(z['share_of_area'], 1)} of the area and {pc(z['share_of_base_rent'], 1)} of base rent."))
    st.markdown("**Risks and flags**")
    for f in res.flags:
        st.markdown(f"- {T(f)}")

    # ---- assumptions (recalculate)
    with st.expander("Buyer assumptions (change one and every figure above reruns)"):
        cur = a.model_dump()
        c = st.columns(3)
        spec = [("vacancy_pct", "Vacancy and credit loss %", 0.0, 25.0, 0.5),
                ("mgmt_fee_pct", "Management fee %", 0.0, 10.0, 0.5),
                ("target_cap", "Target going-in cap %", 3.0, 12.0, 0.25),
                ("exit_cap", "Exit cap %", 3.0, 12.0, 0.25),
                ("rent_growth", "Rent growth %", 0.0, 10.0, 0.5),
                ("expense_growth", "Expense growth %", 0.0, 10.0, 0.5)]
        new = {k: c[i % 3].number_input(label, lo, hi, float(cur[k]) * 100, step, key=f"acq-as-{k}")
               for i, (k, label, lo, hi, step) in enumerate(spec)}
        if st.button("Recalculate", key="acq-recalc"):
            ss["acq_assumptions"] = {k: str(round(v / 100, 6)) for k, v in new.items()}
            st.rerun()
        if ss.get("acq_assumptions"):
            st.caption("These are not the policy defaults.")

    # ---- deliverables
    st.subheader("7. Deliverables")
    notes = lease_ai.history(gov, events)
    d1, d2 = st.columns(2)
    d1.download_button("Download the Excel model (formulas, blue inputs)", acq_model.build_workbook(res, ld),
                       file_name="calder_park_acquisition_model.xlsx",
                       mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", key="acq-xlsx")
    d2.download_button("Download the IC brief (Markdown, cited)", acquisition.ic_brief(res, facts, notes),
                       file_name="calder_park_ic_brief.md", mime="text/markdown", key="acq-brief")


# ---------------------------------------------------------------------- shell

demo = qp.get("demo", "home")
with st.sidebar:
    st.markdown("### Credit Workflow Studio")
    if st.button("Home", width="stretch"):
        go(None)
    for slug, (name, _, _) in DEMOS.items():
        if st.button(name, key=f"nav-{slug}", width="stretch",
                     type="primary" if slug == demo else "secondary"):
            go(slug)
    st.divider()
    st.caption(f"MODE: {ACQUISITION_MODE if demo == 'acquisition' else EXTRACTION_MODE}")
    st.caption("SYNTHETIC DATA. All parties, accounts and amounts are fictional.")
    st.caption(f"Session {ss.sid[:8]}. Reviewer actions are stored per session and are disposable. "
               "No visitor identifiers are stored.")
    if st.button("Reset my session", width="stretch"):
        ss.clear()
        go(demo if demo in DEMOS else None)

{"liquidity": page_liquidity, "cash-flow": page_cash_flow, "periodic-review": page_periodic,
 "acquisition": page_acquisition}.get(demo, page_home)()
