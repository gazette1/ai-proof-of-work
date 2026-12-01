# Credit Workflow Studio

Part of [ai-proof-of-work](../README.md). This folder was moved here from its own repository on 2026-12-01 with its history kept.

Three interactive commercial credit demos with evidence behind every result. One Python repository, one Streamlit app, synthetic data throughout.

| Demo | Question | Deep link |
| --- | --- | --- |
| Liquidity | Can the guarantor actually access the reported funds? | `?demo=liquidity` |
| Cash flow | How much documented cash was available for personal debt service? | `?demo=cash-flow` |
| Periodic review | What changed since the approved credit review? | `?demo=periodic-review` |

**Extraction mode: rules-based.** This is a credit workflow demo with deterministic parsing of the bundled fixtures. No model reads the documents, no API key is needed, and the optional model adapter described in the brief was not built. Claude Code wrote the software; the running product does no inference.

**Synthetic data.** Every party, account, document and amount is invented. The liquidity case follows a pattern I met on a real commercial loan (a trust balance counted toward guarantor liquidity before its access terms were checked); no data, terms or parties from that loan are used. Policies DEMO-LIQ-1, DEMO-CF-1 and DEMO-PR-1 are fictional teaching policies, not lender standards.

![Periodic review comparison](docs/screenshots/07_periodic_compare.png)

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
```

Rebuild the fixtures (byte-for-byte reproducible): `python generate_packages.py`

Optional query parameters for a running app: `&run=1` runs the preselected example on load, `&scenario=alternative` (liquidity), `&scenario=no-receipt` (cash flow), `&compare=1` (periodic review).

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
| `studio/cashflow.py` | DEMO-CF-1. Matches distributions to receipts by entity, period and event reference. |
| `studio/review.py` | DEMO-PR-1. Recomputes every figure from the new period and diffs against the approved baseline. Current documents must name the approved review's borrower and cover 12 complete months. The covenant is tested on the unrounded ratio. |
| `studio/store.py` | SQLite history per session. Triggers reject UPDATE or DELETE of approved rows. Approval runs in one `BEGIN IMMEDIATE` transaction. |
| `studio/pipeline.py` | The single data path used by CLI, app and tests. |
| `app.py` | Streamlit UI. A source click opens the PDF page with the cited line highlighted (PyMuPDF) or the CSV record, beside the extracted value. |
| `generate_packages.py` | Fixture generator. The app never imports it. The manifest holds hashes only, no calculated answers. |

Money arithmetic uses `Decimal`. Ratios are shown rounded down to two decimals, so a displayed coverage figure is never better than the evidence. Missing input stays missing: it is shown as MISSING, BLOCKED or N/A and is never turned into zero. Money calculations, trust disposition, approval and database writes are plain Python.

## Supported inputs

Text-based PDFs and CSVs in the four bundled packages only:

| ZIP | Use | Distinguishing evidence |
| --- | --- | --- |
| `01_liquidity.zip` | Main liquidity demo | Trust statement requires trustee approval; no authority supplied |
| `02_cash_flow.zip` | Personal cash flow | Same distribution on two sources; taxable allocation shown separately |
| `03_periodic_review.zip` | Combined case | Liquidity and cash-flow documents, approved FY2024 review, T-12 operating statement, debt schedule |
| `04_liquidity_alternative.zip` | Counterfactual | A synthetic authorization supports $380,000 of the $650,000 trust balance |

Canonical results: liquidity $830,000 reported, $180,000 documented, $320,000 evidence shortfall against $500,000 (alternative: $560,000 documented, $60,000 above threshold, $270,000 unverified). Cash flow: $220,000 inflow, $120,000 available, 1.50x coverage, $40,000 surplus. Periodic review: NOI $780,000 to $720,000, DSCR 1.30x to 1.20x against a 1.25x fictional minimum, personal coverage 1.50x newly tested.

## Test results

Observed on 2026-12-01, Windows 11, Python 3.13.14:

- `python -m pytest -q`: **135 passed in 49s** (54 acceptance, 56 red-team, 16 finance-control, 9 fuzz, app and release checks).
- Clean checkout, run on the first release before the finance-control tests were added: fresh clone, new virtual environment, `pip install -r requirements.txt`, then the full suite: 119 passed in 54s. Not repeated since.
- `python scripts/capture_screenshots.py` against the running app: walkthrough OK. It clicks through each deep link, fixture switch, evidence drawer, the analyst action, the refused and successful approval, version reopen and session reset, asserting on visible text at each step.
- `python scripts/soak.py 5`: 200 further mutated packets across 5 seeds, 0 crashes, 0 invariant violations. All three workflows together: median 156 ms per cold run.
- Time from deep link to first result on a warm local server: liquidity 1.6s, cash flow 1.8s, periodic review comparison 2.6s.

Acceptance coverage by brief:

- Liquidity: original and alternative totals, unrelated-account authorization, expired authority, authorization above balance, conflicting authorizations, duplicate statement digest, unknown note language, trust-titled account with an unrestricted note, stale statement date, missing terms.
- Cash flow: baseline, duplicate receipt, two independent equal distributions, wrong taxpayer, conflicting receipt, missing receipt, unmatched receipt, missing taxes or obligations, zero denominator, other-obligor debt, mutation, overrides, alternate policy version.
- Periodic review: prior immutability, duplicate import, stale concurrent approval, missing schedule, mismatched period and obligor, open exception surviving approval, idempotent approval, reversal as a new version, narrative and number consistency, newly tested versus zero baseline.

Dependencies in `requirements.txt` are pinned to the versions the tests ran against. Not verified: a hosted deployment, and Python versions other than 3.13.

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
| "Recurring cash" in the cash-flow question | The policy matches receipts; it does not test recurrence | Question reworded to documented cash available |

Not addressed here, also from that review: no model reads documents, no acquisition underwriting workflow, no Excel model, and fixtures written by the same generator the tests use.

## Production readiness

Ready for its stated purpose: a public, read-only portfolio demo on bundled synthetic fixtures.

Not ready for real credit work, and not claimed to be. Known gaps:

- No authentication or roles. Reviewer aliases are free text.
- No upload path, by design. Real documents would need private ingestion with file-type, size, path and nested-archive controls, plus a far broader parser.
- Retention is coarse. Each session adds about 45 KB to one SQLite file; at startup a file over 50 MB is discarded, which drops all demo history at once.
- One SQLite file and one process. Not tested under many simultaneous browser sessions.
- Version ids are 12 hex characters scoped by session id in the store API; the store itself is not an access-control boundary.
- Policies are fictional and simplified. One loan, one guarantor, one partnership, one prior period.
- Not deployed. Behavior on a hosted instance is not verified.

## Walkthroughs (60 to 90 seconds each)

**Liquidity.** Run review. Click "Open the balances behind $830,000". On ACCT-2002 click "Account note" to see the trustee-approval sentence highlighted in the statement. Read the $320,000 documentation gap. Record "Requested proof; no additional documentation provided." Switch to the alternative scenario and see why only $380,000 more qualifies. Export the one-page finding.

**Cash flow.** Run review. Expand the $90,000 taxable allocation: two documents, no cash. Expand the $40,000 distribution: open the partnership extract and the matching receipt, one cash event. Read 1.50x with numerator and denominator. Switch to the test scenario to see the hold: provisional subtotal shown, coverage suppressed. Export the CSV.

**Periodic review.** Run review, then Compare with prior. Open the prior source behind 1.30x and the draft sources behind 1.20x. Personal coverage sits on its own row, marked newly tested. Record a follow-up on each exception, approve the review, then reopen both versions in the tabs. Export the Markdown review and the JSON diff.

## Host the demo (Streamlit Community Cloud)

Not deployed yet. The repository is ready for it:

1. Sign in at share.streamlit.io with GitHub and choose "Create app", then "Deploy a public app from GitHub".
2. Repository `gazette1/ai-proof-of-work`, branch `main`, main file path `credit-workflow-studio/app.py`. Streamlit installs `credit-workflow-studio/requirements.txt` and reads `.streamlit/config.toml` from the repository root.
3. Under Advanced settings choose Python 3.13. No secrets are needed.
4. Deploy, then put the app URL in `PORTFOLIO.md` in place of the live-demo placeholder.

The app writes only `data/studio.db` on the instance's temporary disk. No uploads, credentials or outbound calls.

## Limitations

- The parser reads these teaching layouts only. It is not a tax-return parser or a general statement reader. Scanned pages and unfamiliar layouts are reported as unsupported.
- The policies are simplified and fictional. Nothing here approves, denies or prices credit.
- Results are from a synthetic demo. No loss avoidance, accuracy rate or production deployment is claimed.
- Session isolation is by a random session id in one local SQLite file (`data/studio.db`, ignored by git). "Reset my session" starts a new id; old rows are not purged.
- Cash-flow overrides exist in the engine, tests and CSV export. There is no override form in the UI.
- No upload path exists. The app exposes only the bundled examples.

## Repository layout

```
app.py                  Streamlit entry point
studio/                 pipeline, policies, store, CLI
generate_packages.py    fixture generator
packages/               four synthetic ZIPs with manifests
tests/                  135 tests: acceptance, red team, finance controls, fuzz, app smoke, release checks
scripts/                browser walkthrough, screenshot capture and soak (dev only)
docs/screenshots/       real screenshots of the running app
sample_outputs/         CLI exports from the canonical fixtures
PORTFOLIO.md            portfolio cards
```
