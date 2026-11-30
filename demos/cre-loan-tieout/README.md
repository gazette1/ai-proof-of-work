# Template: generic document intake

This folder is the template that each employer demonstration copies. It runs end to end on synthetic remittance notices: inspect the document for instruction-like text, extract three fields with evidence offsets, apply deterministic rules, propose a simulated record write, and write it only after approval. The sections below are the required README sections. Fill each one in a copied demo; values that are unknown stay unknown.

## 1. Status and evidence disclaimer

Synthetic demonstration. Not employer production usage. This template describes no employer.

## 2. Employer and narrow problem

Not applicable to the template. A demo names one operational task and its intended user.

## 3. Verified findings versus hypotheses

| Verified finding | Source URL | Quoted support | Access date |
|---|---|---|---|

| Hypothesis | Why it is plausible | How it would be verified |
|---|---|---|

## 4. Business boundary

The template workflow extracts an account ID, amount, and currency, compares them with a synthetic reference, and proposes either a matched-record write or a review ticket. It does not move money, notify anyone, or write to any real system.

## 5. Current versus proposed process

Label every current-process step that has not been verified as hypothetical.

| Step | Current (hypothetical) | Proposed | Decision rights |
|---|---|---|---|

## 6. Architecture and integrations

| Component | Kind |
|---|---|
| Extraction model call | REPLAY fixture by default; OpenAI or Anthropic API in LIVE |
| `account-directory` tool | Read-only synthetic fixture |
| Downstream system | Simulated D1 table `simulated_records` |

## 7. Data contracts and deterministic rules

Contracts are in `contracts.ts`. Rules in `workflow.ts`, applied in order: invalid evidence or impossible values give REJECT; an injection flag gives REVIEW; a missing field gives REVIEW; a mismatch with the reference gives REVIEW; otherwise MATCH.

## 8. Evaluation

The generated results table is in `evaluation/reports/latest.md`. The REPLAY fixtures are authored by the seeded generator, so these results show that the kernel and rules reproduce labeled behavior. They do not measure model quality.

## 9. Security and threat model

See `threat-model.md`.

## 10. Human approval and recovery demonstration

Every MATCH or REVIEW decision creates a proposal that an approver must approve or reject. Recovery paths are covered by the kernel tests for crash, retry, fallback, and resume.

## 11. ROI model

See `roi.json`. All template inputs are null, so every output reads "Not estimated, missing evidence."

## 12. Implementation and adoption plan

See `adoption.md`.

## 13. Run locally

From the repository root: `npm test`, `npm run evaluate`, `npm run gate`, `npm run build`.

## 14. Deploy and rollback

See `docs/deployment.md` at the repository root.

## 15. Public demonstration and video links

None. See `deployment.json` and `video-script.md`.

## 16. Limits and non-claims

No production use, verified savings, or endorsement is claimed.
