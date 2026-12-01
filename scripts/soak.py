"""Extra fuzz seeds and a timing soak. Dev tool; not part of the default test run.

    python scripts/soak.py [seeds]
"""
from __future__ import annotations

import random
import statistics
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]

import generate_packages as gen  # noqa: E402
from studio import pipeline  # noqa: E402
from studio.store import Store  # noqa: E402
from test_fuzz_and_app import HOSTILE, run_everything  # noqa: E402

seeds = int(sys.argv[1]) if len(sys.argv) > 1 else 5
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    store = Store(tmp / "soak.db")
    base = gen.review_files(gen.default_spec())
    cases = 0
    for seed in range(1000, 1000 + seeds):
        rnd = random.Random(seed)
        for n in range(40):
            files = dict(base)
            name = rnd.choice(sorted(files))
            data = bytearray(files[name])
            if name.endswith(".csv") and rnd.random() < 0.7:
                lines = data.decode().split("\n")
                i = rnd.randrange(1, len(lines) - 1)
                cells = lines[i].split(",")
                cells[rnd.randrange(len(cells))] = rnd.choice(HOSTILE).replace(",", ";")
                lines[i] = ",".join(cells)
                data = bytearray("\n".join(lines).encode())
            else:
                for _ in range(rnd.randint(1, 40)):
                    data[rnd.randrange(len(data))] = rnd.randrange(256)
            files[name] = bytes(data)
            run_everything(gen.write_zip("03_periodic_review", files, tmp / f"s{seed}_{n}"), store)
            cases += 1
    print(f"fuzz: {cases} mutated packets across {seeds} seeds, 0 crashes, 0 invariant violations")

    times = []
    for _ in range(30):
        t = time.perf_counter()
        pipeline.run_liquidity(pipeline.PACKAGES["liquidity"])
        pipeline.run_cash_flow(pipeline.PACKAGES["cash-flow"])
        pipeline.run_periodic_review(pipeline.PACKAGES["periodic-review"], store, f"soak-{_}")
        times.append(time.perf_counter() - t)
    print(f"timing: all three workflows, 30 cold runs: median {statistics.median(times)*1000:.0f} ms, "
          f"max {max(times)*1000:.0f} ms; db size {Path(store.path).stat().st_size/1024:.0f} KB")
