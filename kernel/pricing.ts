// Price loading, integer cost arithmetic, and reservation sizing.
// All money is integer micro-USD. Arithmetic uses BigInt and rounds up.

import { KernelError, defineContract, int, literal, obj, refine, str } from "./contracts.ts";
import type { Check, Contract, Micros, ValidationIssue } from "./contracts.ts";

export interface PriceEntry {
  sourceUrl: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  maxBillableInputTokens: number;
  maxBillableOutputTokens: number;
  validUntil: string;
  /** Only ordinary text billing is supported; anything else fails closed. */
  billingMode: "standard-text";
}

export interface PricingTable {
  schemaVersion: 1;
  version: string;
  verifiedAt: string | null;
  models: Record<string, PriceEntry>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;

function isoDate(): Check {
  return refine(str({ max: 40, pattern: ISO_DATE }), (value: string, path, issues) => {
    if (Number.isNaN(Date.parse(value))) issues.push({ path, code: "date", message: "Must be an ISO 8601 date." });
  });
}

const priceEntry: Check = obj({
  sourceUrl: str({ min: 8, max: 500, pattern: /^https:\/\// }),
  inputMicrosPerMillion: int({ min: 0, max: 1_000_000_000 }),
  outputMicrosPerMillion: int({ min: 0, max: 1_000_000_000 }),
  maxBillableInputTokens: int({ min: 1, max: 10_000_000 }),
  maxBillableOutputTokens: int({ min: 1, max: 1_000_000 }),
  validUntil: isoDate(),
  billingMode: literal("standard-text"),
});

function modelMap(): Check {
  return (value, path, issues: ValidationIssue[]) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      issues.push({ path, code: "type", message: "Expected an object." });
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (!/^[A-Za-z0-9._:/-]{1,100}$/.test(key)) {
        issues.push({ path: `${path}/${key}`, code: "pattern", message: "Invalid model identifier." });
      }
      priceEntry(entry, `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, issues);
    }
  };
}

export const PricingTableContract: Contract<PricingTable> = defineContract<PricingTable>(
  "pricing-table",
  1,
  obj({
    schemaVersion: literal(1),
    version: str({ min: 1, max: 64 }),
    verifiedAt: (value, path, issues) => {
      if (value === null) return;
      isoDate()(value, path, issues);
    },
    models: modelMap(),
  })
);

/** Returns the price entry or throws; every failure means zero provider calls. */
export function resolvePrice(table: PricingTable | null, model: string, now: number): PriceEntry {
  if (!table) throw new KernelError("PRICING_MISSING", "No pricing table is loaded. LIVE requests are disabled.", 503);
  const raw = typeof table.models === "object" && table.models !== null ? (table.models as Record<string, { billingMode?: unknown }>)[model] : undefined;
  if (raw && raw.billingMode !== "standard-text") {
    throw new KernelError("BILLING_MODE_UNSUPPORTED", "The model's billing mode is not supported.", 503);
  }
  const check = PricingTableContract.validate(table);
  if (!check.ok) throw new KernelError("PRICING_INVALID", "The pricing table is invalid. LIVE requests are disabled.", 503);
  const entry = Object.prototype.hasOwnProperty.call(table.models, model) ? table.models[model] : undefined;
  if (!entry) throw new KernelError("PRICING_MISSING", "No price is configured for the selected model.", 503);
  if (entry.billingMode !== "standard-text") {
    throw new KernelError("BILLING_MODE_UNSUPPORTED", "The model's billing mode is not supported.", 503);
  }
  if (Date.parse(entry.validUntil) <= now) {
    throw new KernelError("PRICING_EXPIRED", "The configured price has expired. Verify prices before LIVE use.", 503);
  }
  return entry;
}

function micros(inputTokens: number, outputTokens: number, entry: PriceEntry): Micros {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
    throw new KernelError("USAGE_INVALID", "Token usage must be non-negative safe integers.", 500);
  }
  const numerator =
    BigInt(inputTokens) * BigInt(entry.inputMicrosPerMillion) + BigInt(outputTokens) * BigInt(entry.outputMicrosPerMillion);
  const value = (numerator + 999_999n) / 1_000_000n;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new KernelError("COST_OVERFLOW", "Cost exceeds safe integer range.", 500);
  return Number(value);
}

/** Estimated cost of reported usage, rounded up to whole micro-USD. */
export function estimateCost(table: PricingTable, model: string, inputTokens: number, outputTokens: number): Micros {
  const entry = table.models[model];
  if (!entry) throw new KernelError("PRICING_MISSING", "No price is configured for the selected model.", 503);
  return micros(inputTokens, outputTokens, entry);
}

/** Largest possible cost of one attempt: full billable input plus the enforced output limit. */
export function maximumAttemptCost(table: PricingTable, model: string, requestedMaxOutputTokens: number): Micros {
  const entry = table.models[model];
  if (!entry) throw new KernelError("PRICING_MISSING", "No price is configured for the selected model.", 503);
  if (!Number.isSafeInteger(requestedMaxOutputTokens) || requestedMaxOutputTokens < 1) {
    throw new KernelError("MODEL_REQUEST_INVALID", "maxOutputTokens must be a positive integer.", 422);
  }
  if (requestedMaxOutputTokens > entry.maxBillableOutputTokens) {
    throw new KernelError("BILLING_MODE_UNSUPPORTED", "Requested output exceeds the billable bound for this model.", 503);
  }
  return micros(entry.maxBillableInputTokens, requestedMaxOutputTokens, entry);
}

export function formatUsd(value: Micros): string {
  const negative = value < 0;
  const abs = Math.abs(value);
  const dollars = Math.floor(abs / 1_000_000);
  const rest = String(abs % 1_000_000).padStart(6, "0");
  return `${negative ? "-" : ""}USD ${dollars}.${rest}`;
}
