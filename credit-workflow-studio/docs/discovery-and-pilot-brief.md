# Discovery and pilot brief: acquisition screening

Status: a working hypothesis for a first discovery call. No customer was interviewed to write it. Every statement about the customer below is an assumption to test, and section 6 lists the questions that would change the design.

## 1. Who this is for

An acquisitions team of 6 to 15 people at a real estate private equity platform or debt fund that screens 20 to 60 multi-tenant industrial, flex or retail deals a month and takes 2 to 4 to investment committee.

- **User:** the analyst or associate who builds the first-pass underwriting from the broker package.
- **Reviewer:** the vice president who signs off before the deal goes on the pipeline call.
- **Buyer:** the head of acquisitions, who cares about deals screened per analyst and about not finding a lease problem after the LOI.

## 2. The current process (assumed)

1. Broker sends an offering memorandum, rent roll, T-12 and sometimes a lease folder.
2. Analyst keys the rent roll and T-12 into the firm's Excel template.
3. Analyst reads the leases for the top tenants, usually only after the deal survives a first screen.
4. Associate checks the model, vice president reviews, a one-page screen goes to the pipeline call.

Where it goes wrong: the rent roll is accurate on its date and wrong for the next twelve months. Amendments, free rent and termination rights sit in the lease folder and are read late or not at all. The seller's NOI carries one-time income and no management fee. Each of these moves price and loan proceeds, and each is found by reading, not by modeling.

## 3. What the pilot does

For each deal in the pilot the tool:

1. Ties the rent roll, the T-12 and the offering memorandum to each other and reports every disagreement.
2. Abstracts the leases and amendments for the largest tenants, with a page citation for every term, and reconciles them to the rent roll.
3. Normalizes the T-12 under the firm's own rules and shows the bridge from the seller's NOI to underwritten NOI.
4. Sizes the loan from the term sheet or the firm's standard debt assumptions.
5. Writes the firm's Excel template (formulas kept) and a cited one-page screen.

The analyst accepts or corrects every abstracted term. Nothing a model proposes enters the numbers without that step.

## 4. Inputs needed from the customer

| Input | Why | Sensitivity |
| --- | --- | --- |
| 5 to 10 closed or dead deals with the full broker package and the lease folder | Ground truth: the firm already knows what the leases said | Confidential; stays in the customer's environment |
| The firm's underwriting template and its normalization rules (vacancy, management fee, reserves, what counts as nonrecurring) | The output has to be their model, not a new one | Internal |
| The screen or IC memo format | Same reason | Internal |
| The final underwriting for each pilot deal | To score the tool against what the team concluded | Confidential |
| One analyst and one reviewer for about 3 hours a week for 4 weeks | Corrections are the training signal for the rules and the acceptance test | |

## 5. Acceptance criteria

Agreed before the pilot starts, scored on the customer's own closed deals:

| Measure | Target | How it is measured |
| --- | --- | --- |
| Lease terms abstracted correctly (rent, expiration, area, abatement, termination right) | 95% of terms on the top five tenants per deal | Against the firm's own abstracts, term by term |
| Terms asserted with a wrong value and a passing citation | Zero | The dangerous error. Any instance is reviewed with the customer |
| Terms the tool declined to assert | Reported, not penalized, if the document does not state them | Abstention list per deal |
| Rent roll and lease disagreements found | Every one the firm found, plus any it missed | Against the final underwriting |
| Underwritten NOI | Within 1% of the firm's final number, with every difference explained by a named rule | Bridge comparison |
| Analyst time to a reviewed first-pass screen | Baseline measured in week 1; target is half | Timed on matched deals, see `analyst-evaluation/` |
| Output opens in the firm's template with formulas intact | Yes or no | Reviewer check |

The pilot fails if a wrong lease term reaches a model without an analyst having accepted it.

## 6. Unresolved assumptions and the questions that test them

1. **Are leases read before the first screen today?** If the team already reads top-tenant leases at screening, the value is time. If not, the value is catching problems earlier, and the measure changes.
2. **How standard is the template?** One firm template is a two-week mapping. One per fund or per property type is a different pilot.
3. **Scanned leases.** The demo reads text PDFs only. What share of the lease folder is scanned, and is OCR already in place?
4. **Lease volume and length.** The demo's lease is two pages. A 60-page lease with five amendments needs chunking, an amendment chain and a test of both. Not built.
5. **Where may documents go?** If broker packages cannot leave the firm's tenant, the model has to run inside it. That decides the architecture before anything else.
6. **Who owns a correction?** If an analyst corrects a term, does the reviewer see it? The demo records the correction and its reason; the firm's review step may need more.
7. **ARGUS.** If the firm's source of truth is an ARGUS file and Excel is downstream, the deliverable is an ARGUS import, not a workbook.
8. **Rollover and leasing costs.** The demo's projection renews every lease at the grown rent. A real screen needs market rent, downtime, tenant improvements and commissions by suite.

## 7. What the demo in this repository proves, and what it does not

Proves: the reconciliation logic, the citation checks on model output, the analyst acceptance step, the bridge, the loan sizing, the formula-bearing workbook and the cited brief, on one synthetic deal.

Does not prove: accuracy on real leases at real length, template mapping for a real firm, OCR, deployment inside a customer environment, or any time saving. Section 5 is how those would be measured.
