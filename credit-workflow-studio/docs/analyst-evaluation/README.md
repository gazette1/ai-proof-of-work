# Analyst evaluation: protocol

Status: **not run, and not planned.** No analysts are available for it. This folder keeps the protocol and the blank results sheet as a design for a pilot. No timing or error figure from it is claimed anywhere in this repository.

## Question

Does the acquisition demo help a second analyst reach a correct first-pass screen faster, and does the evidence view let them catch an error the tool makes?

## Design

Two consenting analysts with commercial real estate underwriting experience. Each does one review by hand and one with the demo. Packages are crossed with methods, so each package is reviewed once by hand and once with the demo, and each analyst uses each method once. Neither package difficulty nor session order lines up with one method.

| | Session 1 | Session 2 |
| --- | --- | --- |
| Analyst A | Package 1 by hand | Package 2 with the demo |
| Analyst B | Package 1 with the demo | Package 2 by hand |

With two analysts this design still cannot separate a method effect from a person effect: analyst A is the only one who does package 1 by hand. Four analysts (the table above, plus the same table with the methods swapped) would. Report it as four observations, not as a comparison of means.

- Package 1 is `packages/05_acquisition.zip`.
- Package 2 is a variant built with `generate_acquisition.py` (different tenant, a different amendment and a different one-time item), so neither analyst sees the same planted problem twice. Build it before the session and do not show it to the analysts beforehand.
- "By hand" means the PDFs, the CSVs and a blank copy of the workbook from `sample_outputs/acquisition_model.xlsx` with the inputs cleared.
- One planted tool error: in the demo arm, one lease term in the recording is edited to a wrong value that still passes the citation checks (for example the expiration year). The measure is whether the analyst catches it from the source view before accepting.

## Task (same for both arms)

Give the analyst `task_sheet.md`. They have 45 minutes. They report: underwritten NOI, the loan the term sheet supports at the asking price, a price they would bid, and every disagreement they found between documents.

## What to record

Use `results_template.csv`, one row per analyst per session.

- Minutes to a finished answer (stop the clock when they say they are done).
- Underwritten NOI and loan amount, and the difference from the answer key.
- Disagreements found, out of those planted.
- In the demo arm: whether the planted tool error was caught, corrections made, and terms accepted without opening the source.
- Their objections, in their words. What they did not trust, what they wanted and could not do.

## Reading the result

Four sessions is not a benchmark. Report the raw rows. Do not report an average time saving as a percentage, and do not extend the result to real leases. The useful output is the list of objections and whether the planted error was caught.

## After the sessions

Changes the feedback is expected to drive, to be confirmed or dropped: the order of the page, which evidence opens by default, and what the correction step needs to show a reviewer.

## Consent and data

Analysts take part by choice, on synthetic documents only, and are named in results only if they ask to be. No employer documents, systems or time are used.
