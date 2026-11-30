# Two-reviewer distribution gate

Two different people review the exact deployed revision. Every item is PASS or FAIL with an evidence link. Any FAIL blocks distribution. Record decisions in the demo's `review.json`.

## CTO checklist

| # | Item | Evidence to link |
|---|---|---|
| 1 | Clean checkout builds and all required tests pass | CI run for the revision |
| 2 | Contracts reject malformed and adversarial inputs | tests 1, 2, 26 |
| 3 | Persistent state, leases, idempotency, crash recovery, and dead letters work | tests 4 to 10, 21 |
| 4 | Retry and fallback behavior is bounded and visible | tests 11, 12, trace table |
| 5 | Concurrent budget tests demonstrate fail-closed enforcement | tests 14 to 18 |
| 6 | Browser cannot access secrets or elevate roles | tests 22, 28, HTTP tests |
| 7 | Approval is enforced at the simulated write boundary | tests 23 to 25 |
| 8 | Traces disclose unknown metrics rather than inventing them | test 27 |
| 9 | Evaluation reports match deployed versions | `npm run gate` output for the revision |
| 10 | Deployment, rollback, cleanup, and ownership are documented | docs/deployment.md |
| 11 | Accessibility checks and manual keyboard review pass | validated harness results at 375px and 1280px, reviewer notes |
| 12 | No external consequential-action capability is present | code review of kernel/approvals.ts and kernel/tools.ts |

## Executive checklist

| # | Item |
|---|---|
| 1 | The problem is narrow and understandable. |
| 2 | Employer facts have sources; hypotheses are labeled. |
| 3 | Current and proposed comparison shows a meaningful operational change. |
| 4 | Demonstration proves the claimed capability end to end. |
| 5 | Evaluation limits and failure examples are disclosed. |
| 6 | ROI inputs are sourced, measured, explicitly assumed, or left unknown. |
| 7 | Capacity value is not presented as savings. |
| 8 | Approval burden and adoption requirements are included. |
| 9 | Pilot success and retirement criteria are explicit. |
| 10 | Public deployment and two-minute video work. |
| 11 | No fabricated results, production claims, endorsements, or testimonials appear. |
