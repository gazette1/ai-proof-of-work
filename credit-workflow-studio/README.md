# Credit Workflow Studio

Part of [ai-proof-of-work](../README.md). This folder was moved here from its own repository on 2026-12-01 with its history kept.

Four interactive commercial real estate workflows with evidence behind every result: one acquisition screen and three credit reviews. One Python repository, one Streamlit app, synthetic data throughout.

**Live demo:** https://credit-workflow-studio.streamlit.app . Straight to the acquisition result: [https://credit-workflow-studio.streamlit.app/?demo=acquisition&run=1&accept=1](https://credit-workflow-studio.streamlit.app/?demo=acquisition&run=1&accept=1)

![Captioned walkthrough](docs/walkthrough.gif)

Captioned walkthrough, 98 seconds, real screenshots, no narration.

**The acquisition case in three sentences.** A seller markets a small-bay industrial property at $13.2MM on $858,000 of NOI, and the rent roll and T-12 tie to that figure. An amendment signed after the offering memorandum cut the largest tenant's rent, gave it three months free and added a termination right; a one-time fee and a missing management fee do the rest, so underwritten NOI is $731,704. The price that meets a 6.50% target is $11.26MM, the lender's DSCR test cuts proceeds by $1.01MM (about $1.0MM of extra equity after the smaller fee), and the output is a formula-bearing Excel model and a cited committee brief.

| Demo | Question | Deep link |
| --- | --- | --- |
| Acquisition | Is the asking price supported by the leases and the operating statement? | `?demo=acquisition` |
| Liquidity | Can the guarantor actually access the reported funds? | `?demo=liquidity` |
| Cash flow | How much documented cash was available for personal debt service? | `?demo=cash-flow` |
| Periodic review | What changed since the approved credit review? | `?demo=periodic-review` |

**Design decisions I made, and why.**

- A model may propose; it may not decide. In the acquisition demo a language model reads one prose lease and its amendment. Every term it proposes must quote the page, the value must be in the quote, the quote must read as a statement of that term, and every term must be answered. "Not stated" is a valid answer. A rejected or missing answer is unresolved: an amended term that fails its checks never falls back to the old lease value. An analyst accepts, overrides or confirms each term before it reaches a figure, an override is labelled as not source-validated wherever it appears, and the decisions are kept append-only. Which document governs is a rule in code.
- Held is a result. With the lease unread, the page shows the seller's case and refuses to underwrite. It does not fall back to the rent roll.
- Calculations are plain code. Normalization, loan sizing, returns and the covenant test never pass through a model. The Excel model is formulas, and a test evaluates those formulas against the engine.
- Tests are written against the failure, not the fixture. The red team, the independent review and the lease evaluation below each started from a failure found by someone or something other than the code's author.

**Extraction mode.** The three credit demos use deterministic parsing of the bundled fixtures; no model reads those documents. The acquisition demo adds one model-assisted step on two documents. The app replays a recorded live run (model, prompt version, latency, tokens and cost are shown) and calls no model itself, so no API key is needed to run anything here. Claude Code wrote the software under my direction.

**Synthetic data.** Every party, account, document and amount is invented. The liquidity case follows a pattern I met on a real commercial loan (a trust balance counted toward guarantor liquidity before its access terms were checked); no data, terms or parties from that loan are used. Policies DEMO-ACQ-1, DEMO-LIQ-1, DEMO-CF-2 and DEMO-PR-1 are fictional teaching policies, not lender or investor standards.

![Acquisition decision](docs/screenshots/14_acquisition_decision.png)

## Setup and run

Python 3.13 was used. From this folder (`credit-workflow-studio/` in the ai-proof-of-work repository):

```
python -m pip install -r requirements.txt
python -m pytest -q
streamlit run app.py
```

CLI, same pipeline as the app:

```
python -m studio run --demo liquidity
python -m studio run --demo liquidity --package packages/04_liquidity_alternative.zip
python -m studio run --demo cash-flow
python -m studio run --demo periodic-review --out sample_outputs
python -m studio run --demo acquisition                    # held: the prose lease has not been reviewed
python -m studio run --demo acquisition --accept --out sample_outputs
```

Rebuild the fixtures (byte-for-byte reproducible): `python generate_packages.py` and `python generate_acquisition.py`

Optional query parameters for a running app: `&run=1` runs the preselected example on load, `&scenario=alternative` (liquidity), `&scenario=no-receipt` (cash flow), `&compare=1` (periodic review), `&accept=1` (acquisition: accept the model's cited lease terms as analyst-1).

## Architecture

```
ingest -> classify -> extract typed facts with evidence -> validate -> versioned policy -> findings -> reviewer action
```

| Module | Role |
| --- | --- |
| `studio/ingest.py` | Opens the ZIP in memory, checks each file against the SHA-256 manifest, reads PDF text (pdfplumber) and CSV records, classifies by title or header. Unknown or textless documents get an explicit unsupported state. |
| `studio/evidence.py` | `Fact` (Pydantic): value, unit, subject, period, document digest, filename, page or row, exact snippet, provenance, validation status. |
| `studio/extract.py` | Deterministic field extraction. Every snippet is re-checked against its cited page or record; a failed check blocks. |
| `studio/liquidity.py` | DEMO-LIQ-1. Account treatment from the explicit statement note, never from a title. An authorization counts only when its operative sentence is wording the policy knows and its signer is the trustee in the account title. |
| `studio/cashflow.py` | DEMO-CF-2. Matches distributions to receipts by entity, period and event reference, then tests recurrence: only an operating distribution counts, capped at the prior year's amount. |
| `studio/review.py` | DEMO-PR-1. Recomputes every figure from the new period and diffs against the approved baseline. Current documents must name the approved review's borrower and loan and cover 12 complete months. The covenant is tested on the unrounded ratio. |
| `studio/store.py` | SQLite history per session. Triggers reject UPDATE or DELETE of approved rows. Approval runs in one `BEGIN IMMEDIATE` transaction. |
| `studio/pipeline.py` | The single data path used by CLI, app and tests for the three credit demos. |
| `studio/acquisition.py` | DEMO-ACQ-1. Rent roll against leases, T-12 normalization and bridge, loan sizing by three tests, returns, price and exit-cap sensitivity, tenant stress, recommendation, cited IC brief. |
| `studio/lease_ai.py` | Prompt, output schema, citation and value checks, governing-document rule, analyst accept and correct. Makes no network call; replays `recordings/`. |
| `studio/acq_model.py` | Writes the Excel model: blue inputs with sources, every other cell a formula. |
| `app.py` | Streamlit UI. A source click opens the PDF page with the cited line highlighted (PyMuPDF) or the CSV record, beside the extracted value. |
| `generate_packages.py`, `generate_acquisition.py` | Fixture generators. The app never imports them. Manifests hold hashes only, no calculated answers. |
| `scripts/record_lease_abstract.py`, `scripts/eval_lease_abstract.py` | The only code that calls a model. Dev tools; they need the `anthropic` package and a credential. |

Money arithmetic uses `Decimal`. Ratios are shown rounded down to two decimals, so a displayed coverage figure is never better than the evidence. Missing input stays missing: it is shown as MISSING, BLOCKED or N/A and is never turned into zero. Money calculations, trust disposition, approval and database writes are plain Python.

## Supported inputs

Text-based PDFs and CSVs in the five bundled packages only:

| ZIP | Use | Distinguishing evidence |
| --- | --- | --- |
| `01_liquidity.zip` | Main liquidity demo | Trust statement requires trustee approval; no authority supplied |
| `02_cash_flow.zip` | Personal cash flow | Same distribution on two sources; taxable allocation shown separately |
| `03_periodic_review.zip` | Combined case | Liquidity and cash-flow documents, approved FY2024 review, T-12 operating statement, debt schedule |
| `04_liquidity_alternative.zip` | Counterfactual | A synthetic authorization supports $380,000 of the $650,000 trust balance |
| `05_acquisition.zip` | Acquisition screen | Offering memorandum, rent roll, monthly T-12, four leases with a basic-provisions page, one prose lease and prose amendment, financing term sheet |

Canonical results: liquidity $830,000 reported, $180,000 documented, $320,000 evidence shortfall against $500,000 (alternative: $560,000 documented, $60,000 above threshold, $270,000 unverified). Cash flow: $220,000 inflow, $120,000 available, 1.50x coverage, $40,000 surplus. Periodic review: NOI $780,000 to $720,000, DSCR 1.30x to 1.20x against a 1.25x fictional minimum, personal coverage 1.50x newly tested. Acquisition: seller NOI $858,000, underwritten NOI $731,703.90, supportable price $11,256,983.08, loan $7,565,682.53 limited by DSCR against $8,580,000 on the seller's NOI, additional equity $1,004,174.30, year-1 cash coverage after free rent 1.16x, levered IRR -1.3% at the ask and 7.5% at the supportable price, stressed year-3 DSCR 0.82x.

## Test results

Observed on 2026-12-01, Windows 11, Python 3.13.14:

- `python -m pytest -q`: **256 passed in 72s**. By file: acquisition 56, red team 56, liquidity, cash flow and periodic review acceptance 47 between them, loan and recurrence 26, second-review defects 24, finance controls 16, third-review defects 14, fuzz, app and release checks 9, ingest and evidence 8. Counts include parametrized cases.
- Clean install, 2026-12-01, on the current code: a fresh copy of every tracked file, a new virtual environment, `pip install -r requirements.txt`, then the full suite: **256 passed in 72s**. The `anthropic` package was not installed in that environment, so the app and the tests run without it.
- `python scripts/capture_screenshots.py` against the running app: walkthrough OK. It clicks through each deep link, fixture switch, evidence drawer, the analyst action, the refused and successful approval, version reopen, session reset, and on the acquisition page the hold, the amendment evidence, acceptance, an attributed correction and the recalculated result, asserting on visible text at each step.
- `python scripts/soak.py 2`: 80 further mutated packets across 2 seeds, 0 crashes, 0 invariant violations.
- Time from deep link to first result on a warm local server: liquidity 2.3s, cash flow 2.3s, periodic review comparison 2.3s, acquisition 2.3s.
- The Excel model's formulas are evaluated in the tests by a small evaluator written for the purpose (`tests/xl_eval.py`) and agree with the engine to the cent, including after an input is changed and when the T-12 already carries a management fee. That evaluator is a test aid, not a spreadsheet. As an independent check the workbook was uploaded to Google Sheets on 2026-12-01: every sheet calculated with no error value, and the loan ($7,565,683), supportable price ($11,256,983), equity ($5,907,974), yearly base rent and the 25-cell sensitivity grid matched the engine. It has not been opened in Microsoft Excel.
- Lease abstraction on independently written documents: see [docs/EVALUATION.md](docs/EVALUATION.md). Under the current checks and a stricter scorer, 113 of the 120 numbers, dates and percentages the answer key says are stated were admitted with the exact value, 7 correct values were held back by the checks, and none was admitted wrong. Two further assertions the key says are not stated were stopped. This is a small synthetic set and not an accuracy claim.

Acceptance coverage by brief:

- Liquidity: original and alternative totals, unrelated-account authorization, expired authority, authorization above balance, conflicting authorizations, duplicate statement digest, unknown note language, trust-titled account with an unrestricted note, stale statement date, missing terms.
- Cash flow: baseline, duplicate receipt, two independent equal distributions, wrong taxpayer, conflicting receipt, missing receipt, unmatched receipt, missing taxes or obligations, zero denominator, other-obligor debt, mutation, overrides, alternate policy version.
- Acquisition: held without accepted lease terms, canonical bridge and loan sizing, T-12 with missing months, one-time and recurring other income, management fee already in the T-12, tampered document, rejected citations (wrong quote, page, document or value), duplicate term, amendment without a date or control clause, recording for other document bytes, partial acceptance, attributed correction, workbook formulas against the engine, a changed workbook input against the engine.
- Periodic review: prior immutability, duplicate import, stale concurrent approval, missing schedule, mismatched period and obligor, open exception surviving approval, idempotent approval, reversal as a new version, narrative and number consistency, newly tested versus zero baseline.

Dependencies in `requirements.txt` are pinned to the versions the tests ran against. The hosted instance runs Python 3.13. Not verified: other Python versions.

## Red team

`tests/test_red_team.py` holds 56 adversarial cases written before any fix. Against the first build, 38 failed and 18 held. Fuzzing then found one more crash. All now pass. The breaks that mattered:

| Attack | First build | Now |
| --- | --- | --- |
| Second, possibly hidden, "No restrictions" note on a restricted statement | Last line won; $650,000 qualified | Contradictory fields are dropped; analyst review |
| Two ending balances on one statement | Last value used | Analyst review, nothing counted |
| Two different statements for one account | First file by name counted | Neither counted |
| Tampered file (manifest hash mismatch) | Finding still issued, with a warning | BLOCKED; no totals, ratios or approval |
| Zero or negative authorization, negative balance | Applied or netted | Analyst review |
| Distribution listed twice on the partnership extract | One receipt supported both; inflow overstated | Conflict; coverage held |
| Second tax return or partnership extract added | Treated as "missing" with a misleading message | Held, stated as more than one document |
| Unreadable amount in a CSV row | Row dropped from the sum; ratio moved | Source validation failure; no figure asserted |
| Negative wages, taxes, living costs or debt service | Used as given | Held |
| Six-month statement with matching six-month schedule | "Annual" DSCR produced | Blocked; a valid 12-month period is required |
| Bad or reversed period dates, earlier period than the baseline | Crash, or accepted | Blocking error |
| Malformed manifest, non-ZIP file, blank first PDF page | Crash | Blocking issue or clean error |
| Amount with 400 digits | Decimal overflow crash | Unreadable value |
| Different baseline document in the same session | Unhandled exception | Refused with a message; history intact |
| Acting on a version from another session | Possible with the version id | Refused when the session is supplied (the app always supplies it) |
| Editing recorded follow-ups after approval via SQL | Possible | Rejected by trigger |
| Markdown image, link or HTML in document or reviewer text | Rendered | Escaped |

Held from the start: path traversal and nested archives, oversized archives, instruction-like text in a statement note, near-miss note wording, wrong beneficiary or future-dated authority, receipts for another owner, entity or year, SQL injection strings in reviewer fields, and concurrent approval (8 threads, one approval; competing drafts, exactly one wins).

## Independent review

On 2026-12-01 a model from a different vendor than the one that wrote the code read the full source as a hiring-bar judge. It did not run the code. Its five control findings were each reproduced as a failing test in `tests/test_finance_controls.py` (14 of 16 cases failed on the first release) and then fixed:

| Finding | First release | Now |
| --- | --- | --- |
| Covenant tested on a rounded ratio | NOI $749,400 on $600,000 of debt service is 1.249; it rounded to 1.25 and passed a 1.25x minimum | Tested on the unrounded quotient; shown as 1.24x with the unrounded figure in the exception |
| Current documents not tied to the borrower | An operating statement and debt schedule for B-02 that agreed with each other produced a DSCR inside the B-01 review | NOI, debt service and DSCR blocked; the same applies to facility terms for another borrower |
| Twelve touched months accepted as a year | January 31 to December 1 passed the 12-month check | The period must run from the first day of a month to the last day of the twelfth |
| Authorization judged on metadata only | A letter reading "Trustee declines to authorize any distribution" qualified $380,000 because account, amount and dates matched | The operative sentence must be wording the policy knows and the signer must be the trustee in the account title; anything else goes to an analyst |
| "Recurring cash" in the cash-flow question | The policy matched receipts; it did not test recurrence | Policy DEMO-CF-2 tests it: only an operating distribution counts, capped at the prior year's amount; return of capital is excluded and unknown wording is held |

After those five, two gaps I found while fixing them were closed the same way (`tests/test_loan_and_recurrence.py`, 26 cases): the review is now bound to a loan as well as a borrower, so a debt schedule for another loan or a mix of loans blocks debt service and DSCR.

The same review said the larger gaps were no model reading documents, no acquisition underwriting, no Excel model, and fixtures written by the generator the tests use. The acquisition demo, `studio/lease_ai.py`, `studio/acq_model.py` and `docs/EVALUATION.md` are the response. Still open from that review: no narrated recording. The app has been hosted since 2026-12-01. No evaluation with other analysts has been run and none is planned; the [protocol](docs/analyst-evaluation/README.md) is kept as a design only.

## Second independent review

After the acquisition demo was pushed, the same outside model graded the repository again. It recomputed the canonical bridge, loan sizing and price and found them correct, then found defects that appear when an ordinary input changes or when the model's output is incomplete. Each was reproduced in `tests/test_regrade_defects.py` (all 24 cases failed first) and fixed:

| Finding | Before | Now |
| --- | --- | --- |
| Management fee already in the T-12 | Underwriting kept the higher actual fee; the projection and the workbook dropped it, so the loan differed between them | One rule in all three: the higher of the assumption and the T-12 fee |
| T-12 rent that differs from the rent roll | An assertion failed | A bridge step; a seller NOI that is not the T-12 total is a separate, flagged step |
| Rejected amended term | Fell back to the old lease value | Unresolved until an analyst supplies it or confirms it is not stated |
| Real quote, wrong field | A free-rent sentence could be filed as the monthly rent | The quote must read as a statement of its field; names and suites must appear in their quote |
| Unanswered terms | Treated like "not stated" | Every field of every document must be answered |
| Suite 100 rent grown 3% a year | Contradicted the amendment | Each suite pays its contract rent until its lease expires |
| "Additional equity" | Ignored the smaller origination fee ($1,014,317.47) | Net of the fee ($1,004,174.30) |
| Coverage after free rent | Not shown | 1.16x in year 1, beside 1.25x on normalized net cash flow |
| Corrections | Kept the old quote with a VALID label; a later one overwrote an earlier one | An override is marked not source-validated; decisions are stored append-only |
| Workbook inputs | Hold and loan term looked editable but were not honored; rows did not cite their sources | Shown but not offered as inputs; every rent roll, lease and T-12 row names its document and location |
| Lease summary pages | A repeated rent line let the last one win; a missing line could crash | Held |
| Facility terms with no borrower, loan or matching guarantor | Covenant test still ran | Blocked |
| Test evaluator | Handled a minus sign before a power differently from Excel | Follows Excel precedence |
| Evaluation scoring | Counted three text fields correct on presence and a missing answer as an abstention | Rescored; see docs/EVALUATION.md |
| Analyst protocol | Package and method were confounded | Crossed design |

A third review followed and found a further set, reproduced in `tests/test_third_review.py` (14 cases, all failing first) and fixed: a term answered twice for one document is now invalid in every occurrence; a concession or termination right that no document is reported to state must be confirmed by the analyst; a lease summary for another tenant is not applied; personal coverage is computed for the guarantor under review; one-time income is judged by distinct months in the engine and the workbook alike; a loan that matures inside the hold, or a term sheet value of zero, holds the result; the tenant stress keeps the T-12 management fee as a floor; only free rent that falls after closing is deducted; and rent entered for a vacant suite in the workbook reaches the cash flow.

Not fixed, and still true: the projection renews every lease with no downtime or leasing cost; the keyword test on quotes cannot tell which of two dates in one sentence is which; a table cell cited without its row is rejected even when correct; nobody else has used it.

## For a pilot

[docs/discovery-and-pilot-brief.md](docs/discovery-and-pilot-brief.md) sets out who the acquisition workflow is for, the inputs a customer would supply, acceptance criteria and the assumptions a first discovery call should test. It is a hypothesis; no customer was interviewed.

## Production readiness

Ready for its stated purpose: a public, read-only portfolio demo on bundled synthetic fixtures.

Not ready for real credit work, and not claimed to be. Known gaps:

- No authentication or roles. Reviewer aliases are free text.
- No upload path, by design. Real documents would need private ingestion with file-type, size, path and nested-archive controls, plus a far broader parser.
- Retention is coarse. Each session adds about 45 KB to one SQLite file; at startup a file over 50 MB is discarded, which drops all demo history at once.
- One SQLite file and one process. Not tested under many simultaneous browser sessions.
- Version ids are 12 hex characters scoped by session id in the store API; the store itself is not an access-control boundary.
- Policies are fictional and simplified. One loan, one guarantor, one partnership, one prior period; one property, one prose lease.
- Analyst decisions on lease terms are stored append-only per session in the demo database. Reviewer aliases are free text, and the `&accept=1` deep link records an automatic acceptance that is labelled as not analyst reviewed.
- The model step is a replay. Live inference in the app, with rate limits, retries, cost controls and a refusal path, is not built.
- Hosted on Streamlit Community Cloud's free tier: one small instance that sleeps when idle and takes up to a minute to wake. Checked there on 2026-12-01 by loading the home page and the acquisition deep link. Not tested under several simultaneous visitors.

## Walkthroughs (60 to 90 seconds each)

**Acquisition.** Run review. Read the hold: every document ties, and the underwriting is still refused. Under "What the amendment changes" open the Amendment source for monthly base rent and see the sentence highlighted. Accept the terms. Read the decision summary, then the bridge from $858,000 to $731,704 and the loan table where the binding test changes. Record an override to monthly rent with a reason, watch the figures move, and open the decision history. Download the Excel model and change the purchase price on the Assumptions sheet.

**Liquidity.** Run review. Click "Open the balances behind $830,000". On ACCT-2002 click "Account note" to see the trustee-approval sentence highlighted in the statement. Read the $320,000 documentation gap. Record "Requested proof; no additional documentation provided." Switch to the alternative scenario and see why only $380,000 more qualifies. Export the one-page finding.

**Cash flow.** Run review. Expand the $90,000 taxable allocation: two documents, no cash. Expand the $40,000 distribution: open the partnership extract and the matching receipt, one cash event. Read 1.50x with numerator and denominator. Switch to the test scenario to see the hold: provisional subtotal shown, coverage suppressed. Export the CSV.

**Periodic review.** Run review, then Compare with prior. Open the prior source behind 1.30x and the draft sources behind 1.20x. Personal coverage sits on its own row, marked newly tested. Record a follow-up on each exception, approve the review, then reopen both versions in the tabs. Export the Markdown review and the JSON diff.

## Hosting (Streamlit Community Cloud)

Deployed at https://credit-workflow-studio.streamlit.app on 2026-12-01 from `main`. Streamlit redeploys on each push to `main`. To deploy a copy:

1. Sign in at share.streamlit.io with GitHub and choose "Create app", then "Deploy a public app from GitHub".
2. Repository `gazette1/ai-proof-of-work`, branch `main`, main file path `credit-workflow-studio/app.py`. Streamlit installs `credit-workflow-studio/requirements.txt` and reads `.streamlit/config.toml` from the repository root.
3. Under Advanced settings choose Python 3.13. No secrets are needed.
4. Deploy.

The app writes only `data/studio.db` on the instance's temporary disk. No uploads, credentials or outbound calls. The acquisition page replays `recordings/suite_100_lease_abstract.json`; it does not call a model.

## Limitations

- The acquisition projection renews every lease at the grown rent with no downtime, tenant improvements or commissions, and takes year-1 expenses from the T-12 with no step-up. It is a screen, not a lease-by-lease cash flow.
- The lease the model reads is two pages. Long leases, chains of amendments and scanned pages are not handled.
- The parser reads these teaching layouts only. It is not a tax-return parser or a general statement reader. Scanned pages and unfamiliar layouts are reported as unsupported.
- The policies are simplified and fictional. Nothing here approves, denies or prices credit.
- Results are from a synthetic demo. No loss avoidance, accuracy rate or production deployment is claimed.
- Session isolation is by a random session id in one local SQLite file (`data/studio.db`, ignored by git). "Reset my session" starts a new id; old rows are not purged.
- Cash-flow overrides exist in the engine, tests and CSV export. There is no override form in the UI.
- No upload path exists. The app exposes only the bundled examples.

## Repository layout

```
app.py                    Streamlit entry point
studio/                   pipeline, policies, lease abstraction checks, Excel model, store, CLI
generate_packages.py      fixture generator, credit demos
generate_acquisition.py   fixture generator, acquisition demo
packages/                 five synthetic ZIPs with manifests
recordings/               one recorded live model run, tied to document hashes
eval/                     independently written lease packets, answer keys and scored runs
tests/                    256 tests
scripts/                  browser walkthrough, screenshots, walkthrough GIF, soak, model recording and evaluation (dev only)
docs/                     screenshots, walkthrough.gif, EVALUATION.md, pilot brief, analyst evaluation protocol
sample_outputs/           CLI exports, including the Excel model and the IC brief
PORTFOLIO.md            portfolio cards
```
