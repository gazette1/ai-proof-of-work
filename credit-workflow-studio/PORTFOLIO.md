# Portfolio cards

**Headline:** Commercial real estate credit and acquisition workflows with evidence behind every decision.

The link marked PLACEHOLDER does not exist yet.

- GitHub: https://github.com/gazette1/ai-proof-of-work/tree/main/credit-workflow-studio
- Live demo: https://credit-workflow-studio.streamlit.app (acquisition result in one click: https://credit-workflow-studio.streamlit.app/?demo=acquisition&run=1&accept=1)
- Captioned walkthrough, 98 seconds, no narration: [docs/walkthrough.gif](docs/walkthrough.gif)
- Narrated walkthrough: PLACEHOLDER (not recorded)

All examples are synthetic. Extraction is rules-based, with one exception: in the acquisition demo a language model reads one prose lease and its amendment. That run is recorded and replayed, every quote is checked against the page, and an analyst accepts or corrects each term.

---

## Acquisition

A rent roll can be right on its date and wrong for the next twelve months. Follow one lease amendment from the page it is written on to the price and the loan.

- **Business question:** Is the asking price supported by the leases and the operating statement?
- **Result:** Seller NOI $858,000, underwritten NOI $731,704. At the $13.2MM ask the going-in cap rate is 5.54% against a 6.50% target; the price that meets the target is $11.26MM. The term sheet's DSCR test limits the loan to $7.57MM, $1.01MM less than the seller's NOI would support. If the largest tenant uses its new termination right, year-3 DSCR is 0.82x.
- **Deliverables:** an Excel model built from formulas (blue inputs, bridge, debt sizing, five-year cash flow, returns, price and exit-cap grid) and a cited investment committee brief.
- **Limitation:** One synthetic deal. The lease is two pages. Each suite pays contract rent until its lease expires, then is assumed to renew with no downtime or leasing cost. The model run is a recording; the app calls no model.
- **Route:** `?demo=acquisition` | **Source:** `studio/acquisition.py`, `studio/lease_ai.py`, `studio/acq_model.py`, `tests/test_acquisition.py`

![Acquisition decision](docs/screenshots/14_acquisition_decision.png)

## Liquidity

A bank statement can show an asset without establishing access to it. Follow the evidence from a reported trust balance to a precise documentation request.

- **Business question:** Can the guarantor actually access the reported funds?
- **Result:** $830,000 reported, $180,000 documented as accessible, a $320,000 evidence shortfall against a $500,000 threshold. The request names the missing trustee authorization.
- **Limitation:** Reads two fictional statement layouts. Unfamiliar note language is routed to an analyst, not interpreted.
- **Route:** `?demo=liquidity` | **Source:** `studio/liquidity.py`, `tests/test_liquidity.py`

![Liquidity evidence drawer](docs/screenshots/02_liquidity_trustee_note_evidence.png)

## Cash flow

Follow a partnership distribution from a tax schedule into the guarantor's cash-flow spread. See how the workflow prevents two documents from turning one payment into two.

- **Business question:** How much documented cash was available for personal debt service?
- **Result:** $120,000 available against $80,000 of personal debt service, 1.50x. The $90,000 taxable allocation is disclosed and excluded; the $40,000 distribution appears in two records, counts once, and passes the recurrence test (operating distribution, no more than the prior year's).
- **Limitation:** A simplified teaching policy and extract, not a complete tax return parser.
- **Route:** `?demo=cash-flow` | **Source:** `studio/cashflow.py`, `tests/test_cash_flow.py`

![Cash flow spread](docs/screenshots/04_cash_flow_result.png)

## Periodic review

Compare the current loan review with its approved predecessor, inspect the evidence behind a coverage exception and record the reviewer's disposition.

- **Business question:** What changed since the approved credit review?
- **Result:** NOI down $60,000 to $720,000, DSCR 1.30x to 1.20x against a 1.25x fictional minimum. The review is approved as a record of open exceptions; the exceptions stay open and the FY2024 version is unchanged.
- **Limitation:** One loan, one prior period, local SQLite. Approval here records a review and authorizes nothing.
- **Route:** `?demo=periodic-review` | **Source:** `studio/review.py`, `studio/store.py`, `tests/test_periodic_review.py`

![Periodic review comparison](docs/screenshots/07_periodic_compare.png)
