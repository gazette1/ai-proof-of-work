# Portfolio cards

**Headline:** Commercial credit workflows with evidence behind every decision.

Links marked PLACEHOLDER do not exist yet.

- GitHub: https://github.com/gazette1/ai-proof-of-work/tree/main/credit-workflow-studio
- Live demo: PLACEHOLDER (not hosted yet; see "Host the demo" in the README)
- 90-second narrated walkthrough: PLACEHOLDER (not recorded)

All examples are synthetic. Extraction is rules-based; no model reads the documents.

---

## Liquidity

A bank statement can show an asset without establishing access to it. Follow the evidence from a reported trust balance to a precise documentation request.

- **Business question:** Can the guarantor actually access the reported funds?
- **Result:** $830,000 reported, $180,000 documented as accessible, a $320,000 evidence shortfall against a $500,000 threshold. The request names the missing trustee authorization.
- **Limitation:** Reads two fictional statement layouts. Unfamiliar note language is routed to an analyst, not interpreted.
- **Route:** `?demo=liquidity` | **Source:** `studio/liquidity.py`, `tests/test_liquidity.py`

![Liquidity evidence drawer](docs/screenshots/02_liquidity_trustee_note_evidence.png)

## Cash flow

Follow a partnership distribution from a tax schedule into the guarantor's cash-flow spread. See how the workflow prevents two documents from turning one payment into two.

- **Business question:** How much recurring cash is available for personal debt service?
- **Result:** $120,000 available against $80,000 of personal debt service, 1.50x. The $90,000 taxable allocation is disclosed and excluded; the $40,000 distribution appears in two records and counts once.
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
