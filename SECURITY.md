# Security

## Reporting

Report a suspected vulnerability privately to the repository owner through the contact listed on the owner's profile. Do not open a public issue with exploit details. Include the affected file, the steps to reproduce, and the impact you observed.

## Secret handling

- Secrets are Cloudflare Worker secrets only. Names used by the code: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPERATOR_PASSCODE`, `APPROVER_PASSCODE`, `IP_HASH_KEY`.
- No secret value belongs in the repository, in `wrangler.jsonc`, in fixtures, in traces, or in logs. `.gitignore` excludes `.env`, `.env.*`, `.dev.vars`, `*.secret`, and `secrets/`.
- Provider error bodies are never read into error messages. Trace attributes are allowlisted and scrubbed. Logs carry request IDs, routes, status codes, safe error codes, and durations only.
- Passcodes must be at least 16 characters. They are compared through fixed-length SHA-256 digests without early exit. Only hashes of session tokens and CSRF tokens are stored.

## Supported deployment model

- One Cloudflare Pages project per demonstration, with its own D1 database and secrets.
- REPLAY is the default for anonymous visitors and makes no model API calls.
- LIVE requires operator or approver sign-in, `LIVE_ENABLED=true`, provider secrets, verified prices in `config/pricing.json`, and non-zero daily caps. Any missing item keeps LIVE disabled.
- The only consequential action is a write to the simulated downstream table after an approver approves the exact proposal hash. There is no path to a real external system.

## Known limits

- The prompt-injection scanner is a deterministic pattern list. Safety does not depend on it: documents cannot select tools, destinations, roles, or approval outcomes.
- Daily caps bound estimated charges under the pinned pricing table, not the provider invoice. Configure provider-side spending alerts separately.
