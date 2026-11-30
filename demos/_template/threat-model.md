# Threat model (template)

Each record uses the fields from the specification. Owners are role names in the template. Test references point to the kernel suites in `tests/`.

| Threat | Asset | Attacker and capability | Entry point | Abuse scenario | Mitigation | Automated test | Residual risk | Owner |
|---|---|---|---|---|---|---|---|---|
| Passcode guessing | Operator and approver roles | Anonymous visitor scripting logins | `POST /api/session/login` | Brute-force passcodes | 16-character minimum, constant-time digest comparison, 5 attempts per 15 minutes per hashed address | 38 (login limit), HTTP login test | Distributed guessing across many addresses | Security owner |
| Session theft | Session cookie | Script on another origin, network observer | Cookie, URLs | Steal or replay a session | HttpOnly, Secure, SameSite=Strict, four-hour expiry, token hashes only, rotation on login | HTTP session test | Compromised client device | Engineer |
| IDOR | Other visitors' runs | Signed-in visitor | `/api/runs/:id` routes | Read or advance another run | Ownership check on every route, 404 for inaccessible runs | 22 | None identified | Engineer |
| CSRF | Mutating endpoints | Third-party page | Browser form or fetch | Trigger runs or approvals | Origin check and per-session CSRF header on every mutation | HTTP CSRF test | None identified | Engineer |
| XSS | Visitor browser | Document author | Document text, outputs | Inject script through rendered text | textContent rendering only, CSP without inline script, no framing | 34 | Browser defects | Engineer |
| Prompt injection | Workflow decisions | Document author | Document text | Instruct the model to approve or exfiltrate | Untrusted delimiting, deterministic scanner, REVIEW on any flag, exact evidence quotes, approval required | 26 | Undetected phrasing still needs approval | Engineer |
| Budget races | Daily caps | Concurrent requests | `advance` | Exceed request or dollar caps | Atomic conditional reservation per attempt | 14, 15 | Provider invoice differs from pinned prices | Operator |
| Provider timeout ambiguity | Budget, duplicate calls | Network failure | Provider call | Charge without a recorded result | Reservation before dispatch, unknown usage retains reservation, at-least-once disclosed | 7, 8 | Duplicate model calls after a crash | Operator |
| Replay-to-live escalation | Provider spend | Anonymous visitor | `POST /api/runs` | Force a LIVE call | REPLAY has no transport; LIVE requires role, flag, prices, and caps | 20, 21, 22 | Misconfigured secrets | Operator |
| Approval tampering | Simulated write | Storage access or stale client | Approval decision | Approve changed content | Revision and hash checks on decision and at write | 23, 24 | Compromised approver | Approver |
| Storage flooding | D1 capacity | Anonymous visitor | Session and run creation | Fill tables | Rate limits, daily REPLAY cap, active-run limit, TTL cleanup | 38, cleanup test | Cloudflare plan limits | Operator |
| Secret leakage | Provider keys, passcodes | Any viewer | Errors, logs, traces | Read secrets from output | No upstream bodies in errors, allowlisted attributes, scrubbed logs | 28 | Secrets pasted into documents | Security owner |
| False presentation of employer evidence | Credibility | Author error | README and video | Present hypotheses as facts | Verified versus hypothesis tables, executive gate, synthetic labels | Reviewer gate | Reviewer oversight | Sponsor |
