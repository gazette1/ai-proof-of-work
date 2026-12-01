"""One shared data path for the CLI, the Streamlit app and the tests.

ingest -> classify -> extract typed facts -> validate evidence -> policy -> findings
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from . import cashflow, liquidity, review
from .evidence import Fact, Issue
from .extract import extract_facts
from .ingest import Packet, load_packet
from .store import ApprovalBlocked, Store

ROOT = Path(__file__).resolve().parent.parent
PACKAGES = {
    "liquidity": ROOT / "packages" / "01_liquidity.zip",
    "liquidity-alternative": ROOT / "packages" / "04_liquidity_alternative.zip",
    "cash-flow": ROOT / "packages" / "02_cash_flow.zip",
    "periodic-review": ROOT / "packages" / "03_periodic_review.zip",
}


@dataclass
class Loaded:
    packet: Packet
    facts: list[Fact]
    issues: list[Issue]          # packet issues plus evidence validation issues

    @property
    def by_id(self) -> dict[str, Fact]:
        return {f.fact_id: f for f in self.facts}


def load(path: str | Path, drop: tuple[str, ...] = ()) -> Loaded:
    packet = load_packet(path)
    if drop:
        packet = packet.without(*drop)
    facts, ev_issues = extract_facts(packet)
    return Loaded(packet, facts, packet.issues + ev_issues)


def liquidity_result(ld: Loaded) -> liquidity.LiquidityResult:
    return liquidity.run_liquidity(ld.packet, ld.facts)


def cash_flow_result(ld: Loaded) -> cashflow.CashFlowResult:
    """Packet integrity failures reach the policy as blocking errors."""
    return cashflow.run_cash_flow(ld.facts, blocking=[i.message for i in ld.packet.issues if i.blocking])


def run_liquidity(path: str | Path) -> tuple[Loaded, liquidity.LiquidityResult]:
    ld = load(path)
    return ld, liquidity_result(ld)


def run_cash_flow(path: str | Path, drop: tuple[str, ...] = ()) -> tuple[Loaded, cashflow.CashFlowResult]:
    ld = load(path, drop)
    return ld, cash_flow_result(ld)


@dataclass
class ReviewRun:
    loaded: Loaded
    baseline: dict | None          # stored baseline version
    draft: dict | None             # stored draft (or already approved) version
    baseline_created: bool = False
    draft_created: bool = False
    error: str = ""


def run_periodic_review(path: str | Path, store: Store, session_id: str,
                        loaded: Loaded | None = None) -> ReviewRun:
    ld = loaded or load(path)
    base = review.build_baseline(ld.packet, ld.facts)
    if base is None:
        return ReviewRun(ld, None, None, error="No readable approved prior review in the packet. "
                         "A periodic review needs an approved baseline.")
    try:
        b_ver, b_new = store.import_baseline(session_id, base, review.baseline_markdown(base))
    except ApprovalBlocked as exc:
        return ReviewRun(ld, None, None, error=str(exc))
    parent = store.head(session_id, base["loan_id"])
    ev_issues = [i for i in ld.issues if i not in ld.packet.issues]
    draft = review.build_draft(ld.packet, ld.facts, ev_issues, b_ver["content"])
    content = draft.model_dump(mode="json")
    head = store.get(parent)
    if head["kind"] == "review" and head["packet_hash"] == content["packet_hash"] \
            and head["policy_versions"] == content["policy_versions"]:
        return ReviewRun(ld, b_ver, head, b_new, False)          # this packet is already the approved head
    meta = {"status": "draft", "version_id": "(draft)", "parent_version": parent, "label": "draft"}
    d_ver, d_new = store.get_or_create_draft(session_id, base["loan_id"], parent, content,
                                             review.review_markdown(content, [], meta))
    return ReviewRun(ld, b_ver, d_ver, b_new, d_new)
