# Implementation and adoption plan (CRE loan-file tie-out)

Owners are roles. Thresholds marked "proposed" are starting points the sponsor confirms in week 1; nothing here has been run with a real lender.

| Week | Accountable owner | Deliverable | Measure or exit condition |
|---|---|---|---|
| 1 | Credit administration manager (process owner) | Confirm the task boundary, eligible files (stabilized multifamily first), and covenant definitions in scope. Time study of the current tie-out on 10 recent files. | Baseline hours per file, files per quarter, and the share of packages with any correction, recorded in `roi.json` as MEASURED with date. |
| 2 | Engineer and information security owner | Map the LOS or servicing export to the `cre-loan-file` contract; read-only servicing access; threat review against `threat-model.md`. | Export validates for 10 of 10 baseline files; security review signed; no write path to any production system. |
| 3 | Engineer and senior credit analyst | Encode each in-scope agreement's NOI, DSCR, debt yield, and occupancy definitions; confirm tolerances in `rules.ts`. | Analyst signs off on every definition and tolerance; labeled set extended with the 10 baseline files (definitions from the agreements, labels from the analyst). |
| 4 | Engineer | Shadow mode, part 1: the workflow runs beside the manual process on new files; no one acts on its output. | Gate passes on the extended labeled set; every exception the analyst found by hand is also raised, or the gap is logged. |
| 5 | Senior credit analyst | Shadow mode, part 2: compare exception lists file by file. | Proposed: no missed BLOCKING exception; false REVIEW exceptions under 1 per file on average. |
| 6 | Credit officer (approver) | Supervised pilot begins: the credit officer approves or rejects each proposal; the analyst still ties out by hand on a 1-in-3 sample. | Approval burden measured (minutes per approval); rejection reasons recorded. |
| 7 | Credit officer and analyst | Pilot continues; returned packages tracked to resolution. | Hours per file (review plus exception handling) measured against the week 1 baseline. |
| 8 | Engineer and operations owner | Runbook: dead letters, resume, rate limits, cleanup, rollback; on-call owner named. | A named owner recovers an injected outage and a malformed extraction without engineering help. |
| 9 | Operations owner | Training for analysts and approvers; written guide to each exception code and its severity. | Every pilot user completes a walkthrough on the synthetic files. |
| 10 | Process owner | Expand to the remaining in-scope files for the quarter's surveillance cycle. | Share of eligible files processed; exceptions per file; time to resolve returned packages. |
| 11 | Process owner and sponsor | Compare measured results with the predeclared criteria; update `roi.json` inputs from MEASURED values. | Capacity value proxy recomputed from measured inputs, with the sensitivity table. |
| 12 | Sponsor (chief credit officer or equivalent) | Continue, revise, or retire decision. | Decision recorded with the evidence used. |

## Measures tracked throughout

- Hours per file: current manual tie-out versus review plus exception handling.
- Exceptions per file by severity, and the share confirmed by the analyst.
- Missed exceptions: anything found by hand that the workflow did not raise (target zero BLOCKING).
- Approval burden: minutes per approval and the rejection rate with reasons.
- Recovery: dead letters per 100 files and time to resume.
- Release gate result for every rule or fixture change.

## Retirement rule

Stop and revert to the documented manual tie-out if any of these holds: no named process owner or approver for more than two weeks; a BLOCKING exception is missed in shadow or pilot and the cause is not fixed and re-tested within one cycle; any write reaches a system other than the approved record target; or, after the week 11 comparison, the measured net capacity value proxy stays below the target the sponsor set in week 1. On retirement, export the audit records (runs, traces, approvals, simulated records) before deleting the deployment.
