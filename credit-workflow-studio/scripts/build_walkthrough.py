"""Build docs/walkthrough.gif: a captioned, silent walkthrough from the real screenshots.

Dev tool only (needs Pillow, which pdfplumber already installs). Run after
scripts/capture_screenshots.py. Each frame is a real screenshot of the running
app with one sentence under it. There is no narration.
"""
from __future__ import annotations

import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SHOTS = Path(__file__).resolve().parent.parent / "docs" / "screenshots"
OUT = SHOTS.parent / "walkthrough.gif"
W, H, BAR = 1000, 633, 120
FRAMES = [   # screenshot, seconds, caption
    ("00_landing", 7, "Four workflows on invented documents. Each answers one credit or investment question and "
                      "shows the source behind every figure."),
    ("12_acquisition_hold", 10, "Acquisition. The rent roll and the T-12 tie to the seller's NOI. The underwriting "
                                "is held anyway: the largest tenant's lease is prose and has not been read."),
    ("13_acquisition_amendment_evidence", 11, "A language model proposes the lease terms. Each quote is checked "
                                              "against the cited page. An amendment signed after the offering "
                                              "memorandum cut the rent to $16,500 a month."),
    ("14_acquisition_decision", 12, "Once an analyst accepts the terms: underwritten NOI is $126K below the "
                                    "seller's, and the price that meets the 6.50% target is $11.26MM against a "
                                    "$13.2MM ask."),
    ("16_acquisition_loan", 10, "The term sheet's DSCR test now binds. Loan proceeds fall by $1.01MM, which the "
                                "buyer funds with about $1.0MM more equity."),
    ("17_acquisition_returns", 11, "Returns at the ask and at the supportable price, a price and exit-cap grid, "
                                   "and the DSCR if the tenant uses its new termination right: 0.82x."),
    ("15_acquisition_after_correction", 9, "An analyst override is attributed, marked as not source-validated, kept in an append-only "
                                           "history and reruns every figure."),
    ("07_periodic_compare", 10, "Periodic review. Every figure is recomputed from the new period. DSCR is 1.20x "
                                "against a 1.25x minimum, and the exception stays open after approval."),
    ("02_liquidity_trustee_note_evidence", 10, "Guarantor liquidity. A $650K trust balance is not counted until "
                                               "the file holds the trustee's authority."),
]
END = ("Synthetic data throughout. One recorded model run is replayed; the app calls no model. "
       "Not a production system. Captioned walkthrough, no narration.")


def font(size: int) -> ImageFont.ImageFont:
    for name in ("arial.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def frame(shot: str | None, caption: str) -> Image.Image:
    canvas = Image.new("RGB", (W, H + BAR), "white")
    if shot:
        img = Image.open(SHOTS / f"{shot}.png").convert("RGB")
        img = img.crop((0, 0, img.width, min(img.height, round(img.width * H / W))))
        canvas.paste(img.resize((W, H), Image.LANCZOS), (0, 0))
    d = ImageDraw.Draw(canvas)
    d.rectangle([0, H, W, H + BAR], fill=(24, 28, 36))
    f = font(21)
    lines = textwrap.wrap(caption, 88)
    y = (H if shot else H // 2 - 40) + (BAR - 28 * len(lines)) // 2
    for line in lines:
        d.text((28, y), line, font=f, fill="white" if shot else (24, 28, 36))
        y += 28
    return canvas


def main() -> None:
    frames = [frame(s, c) for s, _, c in FRAMES] + [frame(None, END)]
    durations = [sec * 1000 for _, sec, _ in FRAMES] + [8000]
    pal = [f.quantize(colors=96, method=Image.MEDIANCUT, dither=Image.Dither.NONE) for f in frames]
    pal[0].save(OUT, save_all=True, append_images=pal[1:], duration=durations, loop=0, optimize=True)
    print(f"{OUT.name}: {len(frames)} frames, {sum(durations) // 1000}s, {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
