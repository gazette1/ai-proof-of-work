"""CLI: python -m studio run --demo liquidity --package packages/01_liquidity.zip"""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
import uuid
from pathlib import Path

from . import EXTRACTION_MODE, acq_model, acquisition, cashflow, lease_ai, liquidity, pipeline, review
from .evidence import ratio, usd
from .store import Store

DEMOS = ("liquidity", "cash-flow", "periodic-review", "acquisition")


def _acquisition(pkg: Path, out: Path | None, accept: bool) -> None:
    ld = acquisition.load(pkg)
    replay = lease_ai.load_recording(ld.packet)
    accepted, facts = None, dict(ld.by_id)
    print(f"Lease abstraction: {'replay of ' + replay.model + ', recorded ' + replay.recorded_at if replay.ok else replay.reason}")
    history: list[str] = []
    if replay.ok and accept:
        gov = lease_ai.resolve(replay.proposals, ld.packet)
        events = lease_ai.accept_all(gov, lease_ai.AUTO)       # a flag, not an analyst: recorded as such
        accepted, notes = lease_ai.apply_decisions(gov, events, ld.packet)
        history = lease_ai.history(gov, events)
        for n in notes:
            print(f"Open: {n}")
    r = acquisition.run_acquisition(ld, {"100": accepted} if accepted else None)
    if accepted:
        facts.update({f.fact_id: f for f in accepted.facts.values()})
    print(f"Policy {r.policy_version} | status {r.status} | recommendation {r.recommendation}")
    for s in r.suites:
        print(f"  Suite {s.suite:<4} rent roll {usd(s.rr_monthly):>10}  lease {usd(s.lease_monthly):>10}  "
              f"{s.status} ({s.lease_source})")
    for line in r.rationale + [f"Hold: {h}" for h in r.holds] + [f"Flag: {f}" for f in r.flags]:
        print(line)
    if out:
        (out / "acquisition_ic_brief.md").write_text(acquisition.ic_brief(r, facts, history), encoding="utf-8")
        if r.status == "COMPLETE":
            (out / "acquisition_model.xlsx").write_bytes(acq_model.build_workbook(r, ld))


def _liquidity(pkg: Path, out: Path | None) -> None:
    ld, r = pipeline.run_liquidity(pkg)
    print(f"Policy {r.policy_version} | test date {r.test_date} | threshold {usd(r.threshold)}")
    for a in r.rows:
        print(f"  {a.alias:<10} reported {usd(a.reported):>10}  documented {usd(a.documented):>10}  "
              f"unresolved {usd(a.unresolved):>10}  {a.disposition}")
    print(f"  {'TOTAL':<10} reported {usd(r.reported_total):>10}  documented {usd(r.documented_total):>10}  "
          f"unresolved {usd(r.unresolved_total):>10}")
    print(f"Status: {r.status}\n{r.finding}")
    for x in r.review_items:
        print(f"Review item: {x}")
    for x in r.next_actions:
        print(f"Next action: {x}")
    if out:
        (out / "liquidity_finding.md").write_text(liquidity.finding_markdown(r, ld.facts, []), encoding="utf-8")


def _cash_flow(pkg: Path, out: Path | None) -> None:
    ld, r = pipeline.run_cash_flow(pkg)
    print(f"Policy {r.policy_version} | subject {r.subject} | period {r.period}")
    for ln in r.lines:
        print(f"  {ln.label:<50} {usd(ln.observed):>10}  {ln.treatment} [{ln.status}]")
    print(cashflow.bridge_text(r))
    print(f"Status: {r.status} | coverage {ratio(r.coverage)}")
    for h in r.holds:
        print(f"Hold: {h}")
    if out:
        (out / "cash_flow_lines.csv").write_text(cashflow.export_csv(r, ld.facts), encoding="utf-8")


def _periodic(pkg: Path, out: Path | None) -> None:
    with tempfile.TemporaryDirectory() as tmp:          # a CLI run is a disposable session
        store = Store(Path(tmp) / "cli.db")
        run = pipeline.run_periodic_review(pkg, store, uuid.uuid4().hex)
        if run.error:
            print(run.error)
            return
        c = run.draft["content"]
        print(f"Policies {c['policy_versions']} | {c['prior_period']} approved -> {c['period']} draft")
        for row in c["rows"]:
            print(f"  {row['label']:<32} prior {row['prior_text']:<14} draft {row['draft_text']:<52} "
                  f"{row['change_text']} [{row['status']}]")
        for e in c["blocking_errors"]:
            print(f"BLOCKING: {e}")
        for e in c["exceptions"]:
            print(f"Open exception: {e['detail']}")
        print("\n".join(c["narrative"]))
        if out:
            meta = {"status": "draft", "version_id": run.draft["version_id"],
                    "parent_version": run.draft["parent_version"], "label": "draft"}
            (out / "periodic_review_draft.md").write_text(review.review_markdown(c, [], meta), encoding="utf-8")
            (out / "periodic_review_diff.json").write_text(
                json.dumps(review.diff_json(c, [], meta), indent=2), encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="studio", description="Credit Workflow Studio (synthetic demos)")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="Run one workflow on a fixture ZIP")
    r.add_argument("--demo", required=True, choices=DEMOS)
    r.add_argument("--package", type=Path, help="Fixture ZIP. Defaults to the bundled example.")
    r.add_argument("--out", type=Path, help="Folder for exports")
    r.add_argument("--accept", action="store_true",
                   help="Acquisition only: accept the model's cited lease terms as analyst-1")
    a = p.parse_args(argv)
    pkg = a.package or (acquisition.PACKAGE if a.demo == "acquisition" else pipeline.PACKAGES[a.demo])
    if a.out:
        a.out.mkdir(parents=True, exist_ok=True)
    print(f"{EXTRACTION_MODE}\nPackage: {pkg}\n")
    try:
        if a.demo == "acquisition":
            _acquisition(pkg, a.out, a.accept)
        else:
            {"liquidity": _liquidity, "cash-flow": _cash_flow, "periodic-review": _periodic}[a.demo](pkg, a.out)
    except ValueError as exc:      # unreadable archive or outside fixture limits
        print(f"ERROR: {exc}")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
