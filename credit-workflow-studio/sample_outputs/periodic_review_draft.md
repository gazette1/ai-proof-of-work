# Periodic credit review, FY2025 (draft)

Synthetic teaching example. All parties and amounts are fictional.

- Status: DRAFT
- Version: 258c78204a75 | Parent: 750bc6b8bf0b
- Borrower: B-01 | Loan: LOAN-7001
- Packet: 03_periodic_review.zip | hash bf6c46ca22f2bed2beac47e2dbbff044c78b6a17f788235dd236ea64e9ada7d6
- Policy versions: cash_flow=DEMO-CF-2, liquidity=DEMO-LIQ-1, periodic_review=DEMO-PR-1

## Comparison with the approved prior review

| Measure | Prior approved | Draft | Change | Status | Prior source | Draft source |
| --- | --- | --- | --- | --- | --- | --- |
| Property NOI | $780,000 | $1,300,000 income - $580,000 expenses = $720,000 | -$60,000 | CHANGED | approved_review_2024.pdf p.1 | operating_statement_t12.csv row 1; operating_statement_t12.csv row 2; operating_statement_t12.csv row 3; operating_statement_t12.csv row 4; operating_statement_t12.csv row 5; operating_statement_t12.csv row 6; operating_statement_t12.csv row 7 |
| Annual property debt service | $600,000 | $600,000 | No change in amount | UNCHANGED AMOUNT, RE-EVIDENCED | approved_review_2024.pdf p.1 | property_debt_schedule.csv row 1; property_debt_schedule.csv row 2; property_debt_schedule.csv row 3; property_debt_schedule.csv row 4; property_debt_schedule.csv row 5; property_debt_schedule.csv row 6; property_debt_schedule.csv row 7; property_debt_schedule.csv row 8; property_debt_schedule.csv row 9; property_debt_schedule.csv row 10; property_debt_schedule.csv row 11; property_debt_schedule.csv row 12 |
| Property DSCR | 1.30x | $720,000 / $600,000 = 1.20x | -0.10x | CHANGED; EXCEPTION | approved_review_2024.pdf p.1 | operating_statement_t12.csv row 1; operating_statement_t12.csv row 2; operating_statement_t12.csv row 3; operating_statement_t12.csv row 4; operating_statement_t12.csv row 5; operating_statement_t12.csv row 6; operating_statement_t12.csv row 7; property_debt_schedule.csv row 1; property_debt_schedule.csv row 2; property_debt_schedule.csv row 3; property_debt_schedule.csv row 4; property_debt_schedule.csv row 5; property_debt_schedule.csv row 6; property_debt_schedule.csv row 7; property_debt_schedule.csv row 8; property_debt_schedule.csv row 9; property_debt_schedule.csv row 10; property_debt_schedule.csv row 11; property_debt_schedule.csv row 12; facility_terms.pdf p.1 |
| Documented guarantor liquidity | $550,000 | $180,000 documented; $650,000 unresolved | -$370,000 (documented). Current verification shortfall $320,000 | CHANGED; EXCEPTION | approved_review_2024.pdf p.1 | facility_terms.pdf p.1; statement_acct_1001.pdf p.1; statement_acct_2002.pdf p.1 |
| Guarantor personal coverage | Not tested | $120,000 / $80,000 = 1.50x | No prior value; no year-over-year change | NEWLY TESTED | approved_review_2024.pdf p.1 | tax_return_extract.pdf p.1; partnership_extract.pdf p.1; cash_activity.csv row 1; personal_budget.pdf p.1; personal_obligations.csv row 1; personal_obligations.csv row 2; personal_obligations.csv row 3 |
| Property description | Multi-tenant flex industrial park, six buildings (fictional). | Multi-tenant flex industrial park, six buildings (fictional). | None | CARRIED FORWARD, NOT RE-EVIDENCED | approved_review_2024.pdf p.1 | none |
| Prior action item 1 | Obtain updated rent roll at next review. | Obtain updated rent roll at next review. | None | CARRIED FORWARD, REQUIRES RECONFIRMATION | approved_review_2024.pdf p.1 | none |
| Prior action item 2 | Confirm property insurance renewal. | Confirm property insurance renewal. | None | CARRIED FORWARD, REQUIRES RECONFIRMATION | approved_review_2024.pdf p.1 | none |

## Change reasons

- Property NOI: Recomputed from the FY2025 T-12 operating statement. The evidence does not state a cause for the change.
- Annual property debt service: Summed from 12 payments on the current debt schedule (2025-01 to 2025-12). Not carried forward from the prior review.
- Property DSCR: NOI and debt service cover the same 12 months (2025-01 to 2025-12) and obligor.
- Documented guarantor liquidity: Documented amount under DEMO-LIQ-1 from the current statements. A lower documented amount reflects current evidence. It is not proof of asset depletion.
- Guarantor personal coverage: Not tested in the prior review. A missing prior field is not a zero baseline. Personal obligor only; property debt service is excluded.
- Property description: Descriptive field preserved from the prior review. The current packet does not re-evidence it.
- Prior action item 1: Open item from the prior review. The current packet does not show it was completed.
- Prior action item 2: Open item from the prior review. The current packet does not show it was completed.

## Narrative

Property NOI for FY2025 is $720,000 ($1,300,000 income - $580,000 expenses = $720,000), $60,000 lower than the $780,000 in the approved FY2024 review. The documents reviewed do not state a cause for the change.
Annual property debt service is $600,000, unchanged from the prior review, and is supported by the FY2025 debt schedule rather than carried forward.
Property DSCR is 1.20x, a change of -0.10x from 1.30x, and is below the 1.25x fictional minimum. This exception is open.
Documented guarantor liquidity is $180,000; $650,000 of reported balances is unresolved, leaving a $320,000 verification shortfall against the $500,000 threshold. The documented figure reflects current evidence and is not proof that assets were depleted.
Guarantor personal coverage is 1.50x. It was not tested in the prior review, so no year-over-year change is stated. It is a separate measure from property DSCR.

## Material exceptions

- **Property DSCR below minimum** (OPEN). Property DSCR 1.20x is below the 1.25x fictional minimum.
  - No acknowledgment recorded.
- **Guarantor liquidity verification shortfall** (OPEN). Documented accessible liquidity $180,000 is $320,000 short of the $500,000 threshold. $650,000 is unresolved.
  - No acknowledgment recorded.