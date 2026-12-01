"""Run the lease abstraction prompt against a live model and record the result.

Dev tool only. Needs the `anthropic` package and ANTHROPIC_API_KEY (or another
credential the SDK resolves). The app never calls a model; it replays the file
this script writes and labels it as a replay.

    python scripts/record_lease_abstract.py                        # the bundled Suite 100 documents
    python scripts/record_lease_abstract.py PACKET.zip OUT.json    # any packet with prose lease documents
"""
from __future__ import annotations

import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import anthropic

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from studio import lease_ai  # noqa: E402
from studio.acquisition import PACKAGE  # noqa: E402
from studio.ingest import load_packet  # noqa: E402

MODEL = "claude-opus-5-5"
PRICE_PER_MTOK = {"input": 4.00, "output": 20.00}       # list price for the model above; check before relying on it


def record(packet_path: Path, out_path: Path) -> dict:
    packet = load_packet(packet_path)
    docs = lease_ai.lease_docs(packet)
    if not docs:
        raise SystemExit("No prose lease documents in the packet.")
    client = anthropic.Anthropic()
    t0 = time.time()
    try:
        resp = client.messages.create(
            model=MODEL,
            max_tokens=16000,
            system=lease_ai.SYSTEM,
            messages=[{"role": "user", "content": lease_ai.build_user_message(docs)}],
            # Structured output. Passed through extra_body because the SDK version this was
            # written against predates the output_config keyword.
            extra_body={"output_config": {"effort": "medium",
                                          "format": {"type": "json_schema", "schema": lease_ai.OUTPUT_SCHEMA}}},
        )
    except anthropic.RateLimitError as exc:
        raise SystemExit(f"Rate limited: {exc.message}") from exc
    except anthropic.APIStatusError as exc:
        raise SystemExit(f"API error {exc.status_code}: {exc.message}") from exc
    except anthropic.APIConnectionError as exc:
        raise SystemExit("Network error reaching the API.") from exc
    latency = round(time.time() - t0, 2)
    if resp.stop_reason != "end_turn":
        raise SystemExit(f"The model stopped with {resp.stop_reason!r}; nothing recorded.")
    text = next(b.text for b in resp.content if b.type == "text")
    output = json.loads(text)
    usage = {"input_tokens": resp.usage.input_tokens, "output_tokens": resp.usage.output_tokens}
    cost = (usage["input_tokens"] * PRICE_PER_MTOK["input"] + usage["output_tokens"] * PRICE_PER_MTOK["output"]) / 1e6
    rec = {
        "recorded_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "mode": "live",
        "model": resp.model,
        "prompt_version": lease_ai.PROMPT_VERSION,
        "latency_s": latency,
        "usage": usage,
        "cost_usd": round(cost, 4),
        "request_id": resp._request_id,
        "doc_digests": {d.filename: d.digest for d in docs},
        "output": output,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(rec, indent=2), encoding="utf-8")
    return rec


if __name__ == "__main__":
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else PACKAGE
    dst = Path(sys.argv[2]) if len(sys.argv) > 2 else lease_ai.RECORDING
    r = record(src, dst)
    print(f"{dst}: {len(r['output']['terms'])} terms, {r['latency_s']}s, "
          f"{r['usage']['input_tokens']} in / {r['usage']['output_tokens']} out, about ${r['cost_usd']}")
