"""Credit Workflow Studio: Streamlit entry point.  Run with: streamlit run app.py

Deep links: ?demo=liquidity | ?demo=cash-flow | ?demo=periodic-review
Optional: &run=1 runs the preselected example on load; &scenario=alternative
(liquidity), &scenario=no-receipt (cash flow), &compare=1 (periodic review).
"""
from __future__ import annotations

import json
import uuid

import fitz  # PyMuPDF, used only to render the cited PDF page
import pandas as pd
import streamlit as st

from studio import EXTRACTION_MODE, cashflow, liquidity, pipeline, review
from studio.evidence import Fact, md_safe, ratio, usd
from studio.store import ApprovalBlocked, StaleParent, Store, default_db_path, rotate_if_large

st.set_page_config(page_title="Credit Workflow Studio", layout="wide")

DEMOS = {
    "liquidity": ("Liquidity", "Can the guarantor actually access the reported funds?",
                  "A statement can show an asset without showing access to it. Follow a reported trust "
                  "balance to a precise documentation request."),
    "cash-flow": ("Cash flow", "How much recurring cash is available for personal debt service?",
                  "Follow a partnership distribution from a tax schedule into the cash-flow spread, "
                  "and see why two records of one payment count once."),
    "periodic-review": ("Periodic review", "What changed since the approved credit review?",
                        "Compare the current review with its approved predecessor, open the evidence behind "
                        "a coverage exception and record the reviewer's disposition."),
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
        st.markdown("**Exact source text**")
        st.code(f.snippet, language=None, wrap_lines=True)
        state = "VALID: snippet found at the cited location" if f.validation == "valid" else \
            f"FAILED: {f.validation_note}"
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
                "Three demos on invented parties, documents and amounts.")
    cols = st.columns(3)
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
               "The synthetic case is independent of any real transaction.")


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
    st.caption(f"MODE: {EXTRACTION_MODE}")
    st.caption("SYNTHETIC DATA. All parties, accounts and amounts are fictional.")
    st.caption(f"Session {ss.sid[:8]}. Reviewer actions are stored per session and are disposable. "
               "No visitor identifiers are stored.")
    if st.button("Reset my session", width="stretch"):
        ss.clear()
        go(demo if demo in DEMOS else None)

{"liquidity": page_liquidity, "cash-flow": page_cash_flow,
 "periodic-review": page_periodic}.get(demo, page_home)()
