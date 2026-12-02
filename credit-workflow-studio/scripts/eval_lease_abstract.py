"""Score the lease abstraction prompt on the independent packets in eval/lease_packets.

Dev tool only. A live run makes one model call per packet (needs `anthropic` and
a credential). The packets and their answer keys were written by a separate
author who was not shown the prompt, the parser or the fixtures.

    python scripts/eval_lease_abstract.py                 # live run, all packets
    python scripts/eval_lease_abstract.py p03 p07         # live run, some packets
    python scripts/eval_lease_abstract.py --rescore       # no model call: replay the saved model outputs
                                                          # of the last live run through the current checks

What the scorer does and does not claim. Numbers, dates, percentages, tenant names,
suites and notice periods are compared for value. A text term that differs only in
form (a "Suite" prefix, a longer phrase that contains the key's phrase) is counted
separately from an exact match. Termination fees and the wording of a termination
right are free text; they are counted as reported, not as correct. A term the model
did not answer at all is counted as omitted, not as an abstention.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from studio import lease_ai  # noqa: E402
from studio.ingest import Packet, SourceDoc  # noqa: E402

PACKETS = ROOT / "eval" / "lease_packets"
OUT = ROOT / "eval" / "results" / "lease_abstract_eval.json"
RESCORED = ROOT / "eval" / "results" / "lease_abstract_eval_rescored.json"
MODEL = "claude-opus-5-5"
PRICE_PER_MTOK = {"input": 4.00, "output": 20.00}
PAGE_BREAK = "=== PAGE BREAK ==="
DOC_TYPE = {"lease": "lease_prose", "amendment": "lease_amendment_prose"}
NOT_SCORED_FOR_MEANING = {"termination_fee"}
WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
         "ten": 10, "eleven": 11, "twelve": 12, "thirty": 30, "sixty": 60, "ninety": 90}
OUTCOMES = ["exact", "same_after_normalizing", "reported_not_scored_for_meaning", "correct_abstention",
            "wrong_value_passed_checks", "asserted_not_in_key", "rejected_by_checks", "missed", "omitted_by_model"]


def load_packet(folder: Path) -> tuple[Packet, dict]:
    gold = json.loads((folder / "gold.json").read_text(encoding="utf-8"))
    docs = []
    for d in gold["documents"]:
        data = (folder / d["file"]).read_bytes()
        pages = [p.strip("\n") for p in data.decode("utf-8").split(PAGE_BREAK)]
        docs.append(SourceDoc(filename=d["file"], digest=hashlib.sha256(data).hexdigest(), kind="txt", data=data,
                              doc_type=DOC_TYPE[d["kind"]], pages=pages))
    return Packet(name=folder.name, path=str(folder), docs=docs), gold


def _norm(s: str) -> str:
    s = re.sub(r"\(fictional\)", "", s or "", flags=re.I)        # the set's marker, not part of a name
    return re.sub(r"\s+", " ", s).strip().lower()


def _period(s: str) -> tuple[int, str] | None:
    """(count, unit) from a notice phrase: '9 months prior written notice', 'nine (9) months', '180 days'."""
    s = _norm(s)
    m = re.search(r"(\d+)\)?\s*(day|month|year)", s) or re.search(r"(\d+)\D{0,12}(day|month|year)", s)
    if m:
        return int(m.group(1)), m.group(2)
    m = re.search(rf"\b({'|'.join(WORDS)})\b\D{{0,12}}(day|month|year)", s)
    return (WORDS[m.group(1)], m.group(2)) if m else None


def classify(field: str, gold: dict, model_status: str, model_value: str) -> str:
    """Outcome for one answer-key term. model_value is the model's own normalized value."""
    stated = gold.get("status") == "found"
    if model_status == "rejected":
        return "rejected_by_checks"
    if model_status in ("omitted", "missing"):
        return "omitted_by_model"
    if not stated:
        return "correct_abstention" if model_status == "not_stated" else "asserted_not_in_key"
    if model_status == "not_stated":
        return "missed"
    want, got = str(gold.get("value", "")), str(model_value)
    kind = lease_ai.FIELDS[field][0]
    if kind != "text":
        a, b = lease_ai._parse(kind, want), lease_ai._parse(kind, got)
        return "exact" if a is not None and a == b else "wrong_value_passed_checks"
    if field in NOT_SCORED_FOR_MEANING:
        return "reported_not_scored_for_meaning"
    if field == "termination_option":
        none_a, none_b = _norm(want) == "none", _norm(got) == "none"
        if none_a != none_b:
            return "wrong_value_passed_checks"
        return "exact" if none_a else "reported_not_scored_for_meaning"
    if field == "termination_notice":
        a, b = _period(want), _period(got)
        if a is None or b is None:
            return "reported_not_scored_for_meaning"
        return "exact" if a == b else "wrong_value_passed_checks"
    if _norm(want) == _norm(got):
        return "exact"
    if field == "suite":
        strip = lambda x: re.sub(r"^(suite|unit|space|bay)\s+", "", _norm(x))          # noqa: E731
        return "same_after_normalizing" if strip(want) == strip(got) else "wrong_value_passed_checks"
    if field == "expense_recovery":
        return "same_after_normalizing" if _norm(want) in _norm(got) else "wrong_value_passed_checks"
    return "wrong_value_passed_checks"


def score(packet: Packet, gold: dict, output: dict) -> list[dict]:
    proposals = lease_ai.check_terms(output, packet, "eval")
    raw = {(str(t.get("filename")), str(t.get("field"))): t for t in output.get("terms", []) if isinstance(t, dict)}
    by_key = {(p.filename, p.field): p for p in proposals}
    rows = []
    for d in gold["documents"]:
        for field in lease_ai.FIELDS:
            g = d["terms"].get(field, {"status": "not_stated"})
            p = by_key.get((d["file"], field))
            status = p.status if p else "omitted"
            value = str(raw.get((d["file"], field), {}).get("value", ""))
            rows.append({"packet": packet.name, "file": d["file"], "field": field, "gold": g,
                         "model_status": status, "model_value": value, "model_page": p.page if p else None,
                         "model_quote": p.quote if p else "", "check_note": p.note if p else "",
                         "outcome": classify(field, g, status, value)})
    return rows


def tally(rows: list[dict]) -> dict[str, int]:
    return {o: sum(r["outcome"] == o for r in rows) for o in OUTCOMES}


def by_kind(rows: list[dict]) -> dict[str, dict[str, int]]:
    numeric = [r for r in rows if lease_ai.FIELDS[r["field"]][0] != "text"]
    text = [r for r in rows if lease_ai.FIELDS[r["field"]][0] == "text"]
    return {"numbers_dates_percentages": tally(numeric), "text_terms": tally(text)}


def rescore() -> dict:
    """Replay the saved model outputs of the last live run through the current checks.
    Same model answers, so any change in the tally is the checks and the scorer alone."""
    saved = json.loads(OUT.read_text(encoding="utf-8"))
    rows = []
    for name, output in sorted(saved["raw_outputs"].items()):
        packet, gold = load_packet(PACKETS / name)
        rows += score(packet, gold, output)
    return {"rescored_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
            "model_outputs_from": saved["run_at"], "model": saved["model"],
            "prompt_version": saved["prompt_version"], "tally": tally(rows), "by_kind": by_kind(rows),
            "terms": [r for r in rows if r["outcome"] not in ("exact", "correct_abstention")]}


def run(names: list[str]) -> dict:
    import anthropic
    client = anthropic.Anthropic()
    results, calls, outputs = [], [], {}
    for folder in sorted(p for p in PACKETS.iterdir() if p.is_dir() and (not names or p.name in names)):
        packet, gold = load_packet(folder)
        t0 = time.time()
        try:
            resp = client.messages.create(
                model=MODEL, max_tokens=16000, system=lease_ai.SYSTEM,
                messages=[{"role": "user", "content": lease_ai.build_user_message(packet.docs)}],
                extra_body={"output_config": {"effort": "medium", "format": {
                    "type": "json_schema", "schema": lease_ai.OUTPUT_SCHEMA}}})
        except anthropic.RateLimitError as exc:
            raise SystemExit(f"{folder.name}: rate limited: {exc.message}") from exc
        except anthropic.APIStatusError as exc:
            raise SystemExit(f"{folder.name}: API error {exc.status_code}: {exc.message}") from exc
        except anthropic.APIConnectionError as exc:
            raise SystemExit(f"{folder.name}: network error") from exc
        if resp.stop_reason != "end_turn":
            raise SystemExit(f"{folder.name}: stopped with {resp.stop_reason!r}")
        output = json.loads(next(b.text for b in resp.content if b.type == "text"))
        usage = {"input_tokens": resp.usage.input_tokens, "output_tokens": resp.usage.output_tokens}
        cost = (usage["input_tokens"] * PRICE_PER_MTOK["input"]
                + usage["output_tokens"] * PRICE_PER_MTOK["output"]) / 1e6
        calls.append({"packet": folder.name, "model": resp.model, "latency_s": round(time.time() - t0, 2),
                      **usage, "cost_usd": round(cost, 4), "description": gold.get("description", ""),
                      "traps": gold.get("traps", []), "documents": len(packet.docs)})
        outputs[folder.name] = output
        results += score(packet, gold, output)
        print(f"{folder.name}: {calls[-1]['latency_s']}s, ${calls[-1]['cost_usd']}", flush=True)
    return {"run_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"), "model": MODEL,
            "prompt_version": lease_ai.PROMPT_VERSION, "tally": tally(results), "by_kind": by_kind(results),
            "calls": calls, "terms": results, "raw_outputs": outputs}


if __name__ == "__main__":
    if "--rescore" in sys.argv:
        out = rescore()
        RESCORED.write_text(json.dumps(out, indent=2), encoding="utf-8")
        print(json.dumps({"tally": out["tally"], "by_kind": out["by_kind"]}, indent=2))
    else:
        out = run([a for a in sys.argv[1:] if not a.startswith("--")])
        OUT.parent.mkdir(parents=True, exist_ok=True)
        OUT.write_text(json.dumps(out, indent=2), encoding="utf-8")
        print(json.dumps(out["tally"], indent=2))
        print(f"total cost about ${sum(c['cost_usd'] for c in out['calls']):.2f}")
