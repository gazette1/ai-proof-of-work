# Investment committee brief: Calder Park Industrial (fictional)

Synthetic teaching example. All parties, documents and amounts are invented.
Policy DEMO-ACQ-1. Packet 05_acquisition.zip (a0aec9c5f2f5). Status: COMPLETE.

## Recommendation: REPRICE

- Normalized NOI is $731,703.90, $126,296.10 below the seller's $858,000.
- At the $13,200,000 asking price the going-in cap rate is 5.54% against a 6.50% target.
- The price that delivers the target on normalized NOI is $11,256,983.08, $1,943,016.92 (14.7%) below the ask.
- At the ask the loan is limited by minimum DSCR to $7,565,682.53 (57.3% of price). The seller's NOI would support $8,580,000; the difference of $1,014,317.47 is additional equity.

Conditions:

- Seller credit at closing for the $49,500 of abated Suite 100 rent.
- Tenant estoppel for Suite 100 confirming the amended terms.
- Updated rent roll that agrees with the Suite 100 lease.
- Updated rent roll that agrees with the Suite 400 lease.

## Seller NOI to underwritten NOI

| Step | Amount | Basis |
| --- | ---: | --- |
| Seller in-place NOI | $858,000 | offering_memorandum_summary.pdf, page 1: "In-place NOI: $858,000.00" [deterministic-parser/1] |
| Remove one-time income: Lease termination fee (former Suite 600 tenant) | -$45,000 | Seen in 1 of 12 months. Fewer than 3 months is treated as nonrecurring. |
| Reset Suite 100 rent to the governing lease | -$18,000 | Rent roll $18,000 a month; governing lease terms $16,500 a month (model, analyst reviewed (analyst-1)). |
| General vacancy and credit loss at 3.00% | -$32,130 | Buyer assumption on base rent plus recoveries. The T-12 shows collections with no allowance. |
| Management fee at 3.00% of effective gross income | -$31,166.10 | The T-12 shows no management fee. A buyer pays a third-party manager. |
| **Normalized NOI** | **$731,703.90** | Year-1 underwriting |

## Rent roll against the leases

| Suite | Tenant | SF | Rent roll monthly | Lease monthly | Rent roll end | Lease end | Result | Lease source |
| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |
| 100 | Northgate Fastener Supply (fictional) | 24,000 | $18,000 | $16,500 | 2030-12-31 | 2030-12-31 | DISAGREES | model, analyst reviewed (analyst-1) |
| 200 | Bellweather Packaging Co. (fictional) | 18,000 | $14,250 | $14,250 | 2029-05-31 | 2029-05-31 | TIES | rules |
| 300 | Orrin Tool and Die (fictional) | 20,000 | $15,000 | $15,000 | 2028-08-31 | 2028-08-31 | TIES | rules |
| 400 | Halden Courier Depot (fictional) | 16,000 | $13,000 | $13,000 | 2029-06-30 | 2027-06-30 | DISAGREES | rules |
| 500 | Pryce Electrical Wholesale (fictional) | 12,000 | $9,500 | $9,500 | 2030-12-31 | 2030-12-31 | TIES | rules |
| 600 | VACANT | 6,000 | $0 | n/a |  |  | VACANT |  |

Evidence for each disagreement:

- Suite 100: Monthly rent: rent roll $18,000, lease $16,500.
  - Rent roll: rent_roll.csv, row 1: "2025-12-01,100,Northgate Fastener Supply (fictional),24000,2021-03-01,2030-12-31,9.00,18000.00,NNN" [deterministic-parser/1]
  - Lease area: lease_suite_100.pdf, page 1: "containing approximately 24,000 rentable square feet" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
  - Lease rent per SF: lease_suite_100_first_amendment.pdf, page 1: "Base Rent shall be $8.25 per rentable square foot of the Premises per annum" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
  - Lease monthly rent: lease_suite_100_first_amendment.pdf, page 1: "payable in equal monthly installments of $16,500.00" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
  - Lease expiration: lease_suite_100_first_amendment.pdf, page 1: "the Expiration Date shall be December 31, 2030" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
  - Termination right: lease_suite_100_first_amendment.pdf, page 1: "Tenant shall have a one-time right to terminate the Lease effective December 31, 2027" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
  - Rent abatement: lease_suite_100_first_amendment.pdf, page 1: "for a total abatement of $49,500.00" [model claude-opus-5-5; prompt lease-abstract/1; replay of a live run recorded 2026-12-01 23:07 UTC; accepted by analyst-1]
- Suite 400: Expiration: rent roll 2029-06-30, lease 2027-06-30.
  - Rent roll: rent_roll.csv, row 4: "2025-12-01,400,Halden Courier Depot (fictional),16000,2022-07-01,2029-06-30,9.75,13000.00,NNN" [deterministic-parser/1]
  - Lease area: lease_suite_400.pdf, page 1: "Rentable area: 16,000 SF" [deterministic-parser/1]
  - Lease rent per SF: lease_suite_400.pdf, page 1: "Annual base rent per SF: $9.75" [deterministic-parser/1]
  - Lease monthly rent: lease_suite_400.pdf, page 1: "Monthly base rent: $13,000.00" [deterministic-parser/1]
  - Lease expiration: lease_suite_400.pdf, page 1: "Expiration date: 2027-06-30" [deterministic-parser/1]
  - Termination right: lease_suite_400.pdf, page 1: "Tenant termination right: None" [deterministic-parser/1]

## Loan sizing at the asking price

| | Seller NOI | Underwritten |
| --- | ---: | ---: |
| NOI | $858,000 | $731,703.90 |
| Net cash flow after reserves | $843,600 | $717,303.90 |
| Loan by maximum loan to price | $8,580,000 | $8,580,000 |
| Loan by minimum DSCR | $8,897,776.49 | $7,565,682.53 |
| Loan by minimum debt yield | $9,533,333.33 | $8,130,043.33 |
| **Loan** | **$8,580,000** | **$7,565,682.53** |
| Binding test | maximum loan to price | minimum DSCR |
| Loan to price | 65.0% | 57.3% |
| DSCR | 1.29x | 1.25x |

Term sheet sources:

- Asking price: offering_memorandum_summary.pdf, page 1: "Asking price: $13,200,000.00" [deterministic-parser/1]
- OM in-place NOI: offering_memorandum_summary.pdf, page 1: "In-place NOI: $858,000.00" [deterministic-parser/1]
- OM stated cap rate: offering_memorandum_summary.pdf, page 1: "Stated cap rate: 6.50%" [deterministic-parser/1]
- Rentable area: offering_memorandum_summary.pdf, page 1: "Rentable area: 96,000 SF" [deterministic-parser/1]
- Maximum LTV: financing_term_sheet.pdf, page 1: "Maximum loan to purchase price: 65.00%" [deterministic-parser/1]
- Minimum DSCR: financing_term_sheet.pdf, page 1: "Minimum DSCR: 1.25x" [deterministic-parser/1]
- Minimum debt yield: financing_term_sheet.pdf, page 1: "Minimum debt yield: 9.00%" [deterministic-parser/1]
- Interest rate: financing_term_sheet.pdf, page 1: "Interest rate: 6.50%" [deterministic-parser/1]
- Amortization: financing_term_sheet.pdf, page 1: "Amortization months: 360" [deterministic-parser/1]
- Loan term: financing_term_sheet.pdf, page 1: "Loan term months: 60" [deterministic-parser/1]
- Origination fee: financing_term_sheet.pdf, page 1: "Origination fee: 1.00%" [deterministic-parser/1]
- Replacement reserve per SF: financing_term_sheet.pdf, page 1: "Replacement reserve per SF per year: $0.15" [deterministic-parser/1]

## Returns

| | At the asking price | At the supportable price |
| --- | ---: | ---: |
| Price | $13,200,000 | $11,256,983.08 |
| Loan | $7,565,682.53 | $7,317,039 |
| Equity | $5,907,974.30 | $4,181,969.21 |
| Going-in cap rate | 5.54% | 6.50% |
| Year-1 cash on cash | 1.59% | 2.70% |
| Average cash on cash | 3.01% | 4.71% |
| Unlevered IRR | 3.47% | 7.22% |
| Levered IRR | -0.82% | 8.02% |
| Equity multiple | 0.96x | 1.44x |

Assumptions: rent growth 3.00%, expense growth 3.00%, vacancy and credit loss 3.00%, management fee 3.00% of effective gross income, exit cap rate 7.00% on year-6 NOI, sale costs 2.00%, closing costs 1.50%, 5-year hold. Year-1 expenses are the T-12 amounts with no step-up.

## Risks and flags

- Suite 100: $49,500 of base rent is abated after closing. It is deducted from year-1 cash flow and is not in normalized NOI.
- Suite 100: rent roll and lease disagree. Monthly rent: rent roll $18,000, lease $16,500.
- Suite 100: tenant termination right. Tenant has a one-time right to terminate the Lease effective December 31, 2027 on not less than six months prior written notice and payment of a termination fee equal to three months of the Base Rent then in effect.
- Suite 400: rent roll and lease disagree. Expiration: rent roll 2029-06-30, lease 2027-06-30.
- Lease rollover inside the 5-year hold: Suite 400 (2027), Suite 300 (2028), Suite 200 (2029), Suite 100 (2030), Suite 500 (2030). That is 90,000 SF, 93.8% of the property. The projection assumes every lease renews at the grown rent with no downtime or leasing cost.
- If Suite 100 terminates on 2027-12-31, year-3 DSCR on the sized loan falls from 1.33x to 0.86x with the space vacant (25.0% of area, 24.2% of base rent).

## Analyst actions on record

- Every governing Suite 100 term: accept by analyst-1

This brief frames a decision for committee. It is not an approval to buy or to lend.