// Step and attempt trace events, redaction, safe logging, and metric aggregation.

import { isPlainObject } from "./contracts.ts";
import type { Json, Micros } from "./contracts.ts";
import type { TraceEvent, TraceKind } from "./state.ts";

/** Attribute keys allowed in traces. Anything else is dropped. */
export const ALLOWED_ATTRIBUTES: readonly string[] = [
  "status",
  "errorClass",
  "errorCode",
  "httpStatus",
  "alert",
  "retryAfterMs",
  "delayMs",
  "nextProvider",
  "role",
  "findingCount",
  "findingRules",
  "tool",
  "toolVersion",
  "disposition",
  "reasonCodes",
  "proposalHash",
  "approvalId",
  "recordId",
  "recovered",
  "interruptedTraces",
  "unknownAttempts",
  "fixtureOrigin",
  "fixtureKey",
  "recordedInputTokens",
  "recordedOutputTokens",
  "measurement",
  "stopReason",
  "usage",
];

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(api[_-]?key|x-api-key|authorization|passcode|password|secret|token|cookie)\b\s*[:=]\s*\S+/gi,
];

/** Replace credential-like substrings. Applied to every string leaving the kernel. */
export function scrubText(text: string, maxLength = 200): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out.length > maxLength ? `${out.slice(0, maxLength)}...` : out;
}

function scrubValue(value: Json, depth: number): Json {
  if (depth > 4) return null;
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrubValue(v, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v as Json, depth + 1);
    return out;
  }
  return value;
}

/** Keep only allowlisted keys, scrub strings, and bound sizes. */
export function redactAttributes(attributes: Record<string, Json>): Json {
  const out: Record<string, Json> = {};
  for (const key of ALLOWED_ATTRIBUTES) {
    if (Object.prototype.hasOwnProperty.call(attributes, key)) {
      const v = attributes[key];
      if (v !== undefined) out[key] = scrubValue(v, 0);
    }
  }
  return out;
}

export interface TraceSeed {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: TraceKind;
  startedAt: number;
  endedAt?: number | null;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  estimatedCostMicros?: Micros | null;
  reservedCostMicros?: Micros;
  pricingVersion?: string | null;
  validation?: TraceEvent["validation"];
  approvalDecision?: TraceEvent["approvalDecision"];
  attributes?: Record<string, Json>;
}

export function makeTrace(seed: TraceSeed): TraceEvent {
  const endedAt = seed.endedAt ?? null;
  return {
    id: seed.id,
    runId: seed.runId,
    stepId: seed.stepId,
    attempt: seed.attempt,
    kind: seed.kind,
    startedAt: seed.startedAt,
    endedAt,
    latencyMs: endedAt === null ? null : endedAt - seed.startedAt,
    provider: seed.provider ?? null,
    model: seed.model ?? null,
    inputTokens: seed.inputTokens ?? null,
    outputTokens: seed.outputTokens ?? null,
    estimatedCostMicros: seed.estimatedCostMicros ?? null,
    reservedCostMicros: seed.reservedCostMicros ?? 0,
    pricingVersion: seed.pricingVersion ?? null,
    validation: seed.validation ?? "NOT_APPLICABLE",
    approvalDecision: seed.approvalDecision ?? null,
    attributes: redactAttributes(seed.attributes ?? {}),
  };
}

export interface TraceSummary {
  events: number;
  providerAttempts: number;
  totalLatencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicros: Micros | null;
  reservedCostMicros: Micros;
  unknownMetricEvents: number;
  interrupted: number;
}

/**
 * Aggregate trace metrics. Any unknown value makes the corresponding total
 * null instead of treating unknown as zero.
 */
export function summarizeTraces(traces: readonly TraceEvent[]): TraceSummary {
  let latency: number | null = 0;
  let input: number | null = 0;
  let output: number | null = 0;
  let cost: number | null = 0;
  let reserved = 0;
  let unknown = 0;
  let interrupted = 0;
  let providerAttempts = 0;
  for (const t of traces) {
    reserved += t.reservedCostMicros;
    const attrs = t.attributes as Record<string, Json>;
    if (isPlainObject(attrs) && attrs.status === "INTERRUPTED") interrupted += 1;
    if (t.kind === "step" || t.kind === "provider") {
      if (t.latencyMs === null) latency = null;
      else if (latency !== null) latency += t.latencyMs;
    }
    if (t.kind === "provider") {
      providerAttempts += 1;
      if (t.inputTokens === null || t.outputTokens === null || t.estimatedCostMicros === null) unknown += 1;
      input = t.inputTokens === null || input === null ? null : input + t.inputTokens;
      output = t.outputTokens === null || output === null ? null : output + t.outputTokens;
      cost = t.estimatedCostMicros === null || cost === null ? null : cost + t.estimatedCostMicros;
    }
  }
  return {
    events: traces.length,
    providerAttempts,
    totalLatencyMs: latency,
    inputTokens: input,
    outputTokens: output,
    estimatedCostMicros: cost,
    reservedCostMicros: reserved,
    unknownMetricEvents: unknown,
    interrupted,
  };
}

// ---------------------------------------------------------------------------
// Safe logging
// ---------------------------------------------------------------------------

export interface LogEvent {
  level: "info" | "warn" | "error";
  event: string;
  requestId?: string;
  runId?: string;
  code?: string;
  status?: number;
  route?: string;
  durationMs?: number;
}

export type Logger = (event: LogEvent) => void;

const LOG_KEYS: readonly (keyof LogEvent)[] = ["level", "event", "requestId", "runId", "code", "status", "route", "durationMs"];

/** Builds a single-line JSON log from allowlisted fields only. */
export function formatLog(event: LogEvent): string {
  const out: Record<string, string | number> = {};
  for (const key of LOG_KEYS) {
    const v = event[key];
    if (v === undefined) continue;
    out[key] = typeof v === "string" ? scrubText(v, 120) : v;
  }
  return JSON.stringify(out);
}

export function consoleLogger(write: (line: string) => void): Logger {
  return (event) => write(formatLog(event));
}

export const silentLogger: Logger = () => {};
