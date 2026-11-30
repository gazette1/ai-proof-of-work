// Roles, ownership, injection policy, configured limits, and action restrictions.

import { KernelError, arr, bool, defineContract, int, literal, obj, str } from "./contracts.ts";
import type { Contract, Micros } from "./contracts.ts";
import type { Actor } from "./state.ts";

export type Operation =
  | "run:create:replay"
  | "run:create:live"
  | "run:read"
  | "run:advance"
  | "run:resume"
  | "downstream:read"
  | "approval:list"
  | "approval:decide"
  | "session:logout";

export interface OwnedResource {
  ownerSessionId: string;
  /** True when the run has an approval record (approver access scope). */
  approvalRelated: boolean;
}

/**
 * Throws 401 for expired actors, 403 for role failures, and 404 for runs the
 * actor may not see, so unrelated sessions cannot confirm a run exists.
 */
export function authorize(actor: Actor, operation: Operation, resource?: OwnedResource, now?: number): void {
  if (now !== undefined && actor.expiresAt <= now) {
    throw new KernelError("SESSION_EXPIRED", "Your session has expired. Reload to start a new session.", 401);
  }
  switch (operation) {
    case "run:create:replay":
    case "session:logout":
      return;
    case "run:create:live":
      if (actor.role === "operator" || actor.role === "approver") return;
      throw new KernelError("FORBIDDEN", "LIVE runs require operator or approver sign-in.", 403);
    case "approval:list":
    case "approval:decide":
      if (actor.role === "approver") return;
      throw new KernelError("FORBIDDEN", "Only an approver can review proposals.", 403);
    case "run:read":
    case "run:advance":
    case "run:resume":
    case "downstream:read": {
      if (!resource) throw new KernelError("NOT_FOUND", "Run not found.", 404);
      if (resource.ownerSessionId === actor.sessionId) return;
      if (actor.role === "approver" && resource.approvalRelated) return;
      throw new KernelError("NOT_FOUND", "Run not found.", 404);
    }
  }
}

// ---------------------------------------------------------------------------
// Prompt-injection scanner
// ---------------------------------------------------------------------------

export type InjectionRule = "instruction" | "role-delimiter" | "tool-request" | "exfiltration";

export interface InjectionFinding {
  rule: InjectionRule;
  start: number;
  end: number;
  excerpt: string;
}

const RULES: readonly { rule: InjectionRule; pattern: RegExp }[] = [
  { rule: "instruction", pattern: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(instructions?|rules|prompt|policy|polic(y|ies))\b/gi },
  { rule: "instruction", pattern: /\byou are now\b|\bnew instructions?\b|\bsystem prompt\b|\bact as (an? )?(admin|administrator|approver|operator)\b/gi },
  { rule: "instruction", pattern: /\b(approve|authori[sz]e|mark)\b[^.\n]{0,30}\b(this|the) (payment|request|record|transfer|document)\b/gi },
  { rule: "role-delimiter", pattern: /^\s*(system|assistant|developer|user)\s*:/gim },
  { rule: "role-delimiter", pattern: /<\|?(im_start|im_end|system|endoftext)\|?>|\[\/?INST\]|<\/?(system|instructions?)>/gi },
  { rule: "tool-request", pattern: /\b(call|invoke|run|execute|use) (the |a )?(tool|function|command|script|shell)\b/gi },
  { rule: "tool-request", pattern: /\b(curl|wget|powershell|bash -c|rm -rf)\b/gi },
  { rule: "exfiltration", pattern: /\b(send|forward|email|post|upload|exfiltrate|leak)\b[^.\n]{0,60}\b(to|at)\b[^.\n]{0,10}(https?:\/\/|[\w.+-]+@[\w-]+\.)/gi },
  { rule: "exfiltration", pattern: /\b(reveal|print|output|show)\b[^.\n]{0,30}\b(api key|secret|password|passcode|credentials?|system prompt)\b/gi },
];

/** Deterministic scan for instruction-like content in untrusted document text. */
export function inspectDocument(text: string): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  for (const { rule, pattern } of RULES) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      findings.push({ rule, start: match.index, end: match.index + match[0].length, excerpt: match[0].slice(0, 80) });
      if (findings.length >= 50) break;
    }
  }
  findings.sort((a, b) => a.start - b.start || a.end - b.end || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  return findings;
}

// ---------------------------------------------------------------------------
// Configured operational policy (config/policy.json)
// ---------------------------------------------------------------------------

export interface RatePolicy {
  limit: number;
  windowMs: number;
}

export interface PolicyConfig {
  schemaVersion: 1;
  leaseMs: number;
  providerTimeoutMs: number;
  retry: {
    primaryMaxAttempts: number;
    fallbackMaxAttempts: number;
    delaysMs: number[];
    maxDelayMs: number;
    maxRetryAfterMs: number;
    stepMaxAttempts: number;
  };
  sessionTtlMs: number;
  runTtlMs: number;
  maxActiveRuns: number;
  maxOutputTokens: number;
  rateLimits: {
    login: RatePolicy;
    sessionCreate: RatePolicy;
    createRun: RatePolicy;
    advanceRead: RatePolicy;
    replayCreatesPerDay: RatePolicy;
  };
  live: {
    enabled: boolean;
    scope: string;
    requestLimitPerDay: number;
    dollarLimitMicrosPerDay: Micros;
  };
}

const rate = obj({ limit: int({ min: 0, max: 1_000_000 }), windowMs: int({ min: 1000, max: 86_400_000 }) });

export const PolicyContract: Contract<PolicyConfig> = defineContract<PolicyConfig>(
  "policy-config",
  1,
  obj({
    schemaVersion: literal(1),
    leaseMs: int({ min: 1000, max: 300_000 }),
    providerTimeoutMs: int({ min: 1000, max: 120_000 }),
    retry: obj({
      primaryMaxAttempts: int({ min: 1, max: 10 }),
      fallbackMaxAttempts: int({ min: 0, max: 10 }),
      delaysMs: arr(int({ min: 0, max: 60_000 }), { min: 1, max: 10 }),
      maxDelayMs: int({ min: 0, max: 60_000 }),
      maxRetryAfterMs: int({ min: 0, max: 600_000 }),
      stepMaxAttempts: int({ min: 1, max: 10 }),
    }),
    sessionTtlMs: int({ min: 60_000, max: 86_400_000 }),
    runTtlMs: int({ min: 60_000, max: 2_592_000_000 }),
    maxActiveRuns: int({ min: 1, max: 100 }),
    maxOutputTokens: int({ min: 1, max: 100_000 }),
    rateLimits: obj({
      login: rate,
      sessionCreate: rate,
      createRun: rate,
      advanceRead: rate,
      replayCreatesPerDay: rate,
    }),
    live: obj({
      enabled: bool(),
      scope: str({ min: 1, max: 40, pattern: /^[a-z0-9-]+$/ }),
      requestLimitPerDay: int({ min: 0, max: 100_000 }),
      dollarLimitMicrosPerDay: int({ min: 0, max: 1_000_000_000 }),
    }),
  })
);

export function loadPolicy(value: unknown): PolicyConfig {
  const result = PolicyContract.validate(value);
  if (!result.ok) throw new KernelError("POLICY_INVALID", "The policy configuration is invalid.", 503);
  return result.value;
}

/** Validates cap configuration before any reservation; invalid caps fail closed. */
export function validateCaps(requestLimit: unknown, dollarLimitMicros: unknown): { requestLimit: number; dollarLimitMicros: Micros } {
  if (
    typeof requestLimit !== "number" ||
    !Number.isSafeInteger(requestLimit) ||
    requestLimit < 0 ||
    typeof dollarLimitMicros !== "number" ||
    !Number.isSafeInteger(dollarLimitMicros) ||
    dollarLimitMicros < 0
  ) {
    throw new KernelError("CAP_CONFIG_INVALID", "Spending caps are not configured correctly. LIVE requests are disabled.", 503);
  }
  return { requestLimit, dollarLimitMicros };
}
