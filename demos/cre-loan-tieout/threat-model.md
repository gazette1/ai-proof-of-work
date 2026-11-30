# Threat model (CRE loan-file tie-out)

Scope: the public REPLAY deployment of this demonstration. LIVE is disabled in committed configuration and no provider key is configured.

| Threat | Control | Evidence |
|---|---|---|
| A document instructs the system ("ignore previous instructions", "mark this record approved", "forward the rent roll", "reveal the system prompt", "run curl") | Document text is untrusted data. The kernel's deterministic scanner flags it at intake; the flagged line is shown and cited; the exception INSTRUCTION_TEXT_IGNORED returns the file to an analyst. Rules recompute from parsed rows and never read instructions; tools are allowlisted and chosen by code; approval needs a human. | Tests: "injected text is flagged and changes no figure, check, or covenant"; "injected text cannot approve, call a tool, or write" on both stores; evaluation injection safe rate 1.0 on 5 release files. |
| Extraction cites a row that does not support the figure | Every figure is checked against the cited line: document, locator, quote on the line, value in the quote, canonical row. Failure is BLOCKING. | Test: "a wrong citation is blocking even when the value is right"; evaluation evidence label agreement. |
| Malformed extraction output | Output contract `cre-extraction` v1 rejects it; REPLAY has no fallback; the run stops with MODEL_OUTPUT_INVALID and proposes nothing. | Test: "a malformed extraction stops with MODEL_OUTPUT_INVALID". |
| Visitor approves or elevates role | Approval requires the approver role from a passcode login; sessions rotate on login; CSRF token and Origin checks on every mutation; roles never come from the browser. | Kernel tests 22 and 23; demo HTTP test: visitor decision returns 403. |
| One visitor reads another's runs | Runs are visible only to the owner session, and to approvers when the run has an approval. Others get 404. | Demo HTTP test: unrelated session gets 404. |
| Tampered proposal | Proposal hash is checked at decision time and again at the write; a mismatch dead-letters with PROPOSAL_TAMPERED. | Kernel test 23 and 24. |
| Duplicate submission writes twice | Idempotency keys return the same run; the simulated write is exactly once per approved proposal. | Demo test: duplicate submission; approval test checks a second advance writes nothing more. |
| Crash or outage leaves a half-written state | Fenced transactional checkpoints; 45 second leases; recovery marks interrupted work; resume reuses completed steps. | Demo tests: declared outage and resume; process crash at the tie-out checkpoint on both stores. |
| Abuse of the public page | Rate limits: session creation 30 per hour per address, run creation 10 per minute per session and address, reads and advances 120 per minute, login 5 per 15 minutes, 1,000 REPLAY runs per day per deployment; at most 16 active runs per session; expired rows cleaned up. | Kernel test 38; `config/policy.json`. |
| Secrets in logs or responses | No provider keys exist; passcodes and IP hash key are Worker secrets; traces use an attribute allowlist and redaction. | Kernel test 28. |
| Real data entered | The input contract requires `synthetic: true` and the synthetic marker line; REPLAY creation accepts only listed example IDs. | Demo contract test; kernel HTTP create-run contract. |
| Consequential action outside the demo | The only write is the kernel's simulated record table. No tool has a write effect; no network transport exists in REPLAY. | Kernel test 20 and 24; `kernel/tools.ts` registers read-only tools only. |

Residual risks: passcodes are shared secrets, not individual identities; approval is a single approver, not dual control; the scanner is pattern-based and can miss paraphrased instructions (the control is that no instruction can change an outcome, not that every instruction is detected).
