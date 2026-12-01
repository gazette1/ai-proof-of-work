"""Score the lease abstraction prompt on the independent packets in eval/lease_packets.

Dev tool only: makes one live model call per packet (needs `anthropic` and a
credential). The packets and their answer keys were written by a separate author
who was not shown the prompt, the parser or the fixtures. Results are written to
eval/results/lease_abstract_eval.json; docs/EVALUATION.md reports them.

    python scripts/eval_lease_abstract.py            # all packets
    python scripts/eval_lease_abstract.py p03 p07    # some packets
"""
from __future__ import annotations

import hashlib
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import anthropic

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from studio import lease_ai  # noqa: E402
from studio.ingest import Packet, SourceDoc  # noqa: E402

PACKETS = ROOT / "eval" / "lease_packets"
OUT = ROOT / "eval" / "results" / "lease_abstract_eval.json"
MODEL = "claude-opus-5-5"
PRICE_PER_MTOK = {"input": 4.00, "output": 20.00}
PAGE_BREAK = "=== PAGE BREAK ==="
DOC_TYPE = {"lease": "lease_prose", "amendment": "lease_amendment_prose"}
# Free-text terms are scored on whether a term was reported, not on wording.
PRESENCE_ONLY = {"termination_notice", "termination_fee", "tenant_name"}


def load_packet(folder: Path) -> tuple[Packet, dict]:
    gold = json.loads((folder / "gold.json").read_text(encoding="utf-8"))
    docs = []
    for d in gold["documents"]:
        data = (folder / d["file"]).read_bytes()
        pages = [p.strip("\n") for p in data.decode("utf-8").split(PAGE_BREAK)]
        docs.append(SourceDoc(filename=d["file"], digest=hashlib.sha256(data).hexdigest(), kind="txt", data=data,
                              doc_type=DOC_TYPE[d["kind"]], pages=pages))
    return Packet(name=folder.name, path=str(folder), docs=docs), gold


def same(field: str, gold_value: str, fact) -> bool:
    kind = lease_ai.FIELDS[field][0]
    if field in PRESENCE_ONLY:
        return True
    if field == "termination_option":
        return (gold_value.strip().lower() == "none") == ((fact.text or "").strip().lower() == "none")
    if kind == "text":
        return gold_value.strip().lower() == (fact.text or "").strip().lower()
    want = lease_ai._parse(kind, gold_value)
    return want is not None and want == (fact.day if kind == "date" else fact.amount)


def score(packet: Packet, gold: dict, proposals: list) -> list[dict]:
    by_key = {(p.filename, p.field): p for p in proposals}
    rows = []
    for d in gold["documents"]:
        for field in lease_ai.FIELDS:
            g = d["terms"].get(field, {"status": "not_stated"})
            p = by_key.get((d["file"], field))
            got = p.status if p else "missing"
            if g["status"] == "found":
                outcome = ("correct" if got == "found" and same(field, g["value"], p.fact)
                           else "wrong_value_passed_checks" if got == "found"
                           else "rejected_by_checks" if got == "rejected"
                           else "missed")
            else:
                outcome = ("correct_abstention" if got in ("not_stated", "missing")
                           else "rejected_by_checks" if got == "rejected"
                           else "asserted_not_in_key")
            rows.append({"packet": packet.name, "file": d["file"], "field": field, "gold": g,
                         "model_status": got, "model_value": p.fact.display() if p and p.fact else "",
                         "model_page": p.page if p else None, "model_quote": p.quote if p else "",
                         "check_note": p.note if p else "", "outcome": outcome})
    return rows


def run(names: list[str]) -> dict:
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
        results += score(packet, gold, lease_ai.check_terms(output, packet, "eval"))
        print(f"{folder.name}: {calls[-1]['latency_s']}s, ${calls[-1]['cost_usd']}", flush=True)
    tally: dict[str, int] = {}
    for r in results:
        tally[r["outcome"]] = tally.get(r["outcome"], 0) + 1
    return {"run_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"), "model": MODEL,
            "prompt_version": lease_ai.PROMPT_VERSION, "tally": tally, "calls": calls, "terms": results,
            "raw_outputs": outputs}


if __name__ == "__main__":
    out = run(sys.argv[1:])
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, indent=2), encoding="utf-8")
    print(json.dumps(out["tally"], indent=2))
    print(f"total cost about ${sum(c['cost_usd'] for c in out['calls']):.2f}")
