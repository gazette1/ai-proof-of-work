# Analyst finding: guarantor liquidity

Synthetic teaching example. All parties and amounts are fictional.
Policy DEMO-LIQ-1. Packet 01_liquidity.zip (0a2b12612416). Extraction: deterministic rules, no model inference.

- Guarantor: Marlowe T. Quill
- Test date: 2025-12-31 (facility_terms.pdf, page 1: "Liquidity test date: 2025-12-31")
- Threshold: $500,000 (facility_terms.pdf, page 1: "Minimum guarantor liquidity: $500,000.00")
- Status: VERIFICATION REQUIRED

## Accounts

| Account | Reported | Documented accessible | Unresolved | Disposition |
| --- | ---: | ---: | ---: | --- |
| ACCT-1001 | $180,000 | $180,000 | $0 | QUALIFIES |
| ACCT-2002 | $650,000 | $0 | $650,000 | NOT DOCUMENTED AS ACCESSIBLE |
| Total | $830,000 | $180,000 | $650,000 | |

## Finding

Documented accessible liquidity is $180,000 against a $500,000 threshold: a $320,000 evidence shortfall. $650,000 of reported balances is unverified. This is a documentation gap. It is not a conclusion about the guarantor's total wealth.

## Basis by account

**ACCT-1001** (QUALIFIES). Titled individually to the guarantor and the statement note shows no restriction.
- Balance: statement_acct_1001.pdf, page 1: "Ending balance: $180,000.00"
- Owner: statement_acct_1001.pdf, page 1: "Registered owner: Marlowe T. Quill"
- Beneficiary: statement_acct_1001.pdf, page 1: "Named beneficiary: None listed"
- Statement date: statement_acct_1001.pdf, page 1: "Statement date: 2025-12-31"
- Account note: statement_acct_1001.pdf, page 1: "Account note: No restrictions on withdrawal."

**ACCT-2002** (NOT DOCUMENTED AS ACCESSIBLE). The statement note requires trustee approval and the packet holds no trustee authority. A beneficiary name alone does not establish immediate access.
- Balance: statement_acct_2002.pdf, page 1: "Ending balance: $650,000.00"
- Owner: statement_acct_2002.pdf, page 1: "Registered owner: Quill Family Trust, Ada Renwick, Trustee"
- Beneficiary: statement_acct_2002.pdf, page 1: "Named beneficiary: Marlowe T. Quill"
- Statement date: statement_acct_2002.pdf, page 1: "Statement date: 2025-12-31"
- Account note: statement_acct_2002.pdf, page 1: "Account note: Distributions require trustee approval."

## Requested support and next actions

- Trustee authorization for ACCT-2002 stating the amount available to the guarantor and effective on 2025-12-31.

This finding addresses documentation only. It is not an approval or a denial of credit.