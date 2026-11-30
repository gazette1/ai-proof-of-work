// Atomic daily caps, attempt reservations, settlement, and rate limits.
// The arithmetic and conditional updates live in the store; this module adds
// policy: UTC day selection, fail-closed validation, and error mapping.

import { KernelError, sha256 } from "./contracts.ts";
import type { Micros } from "./contracts.ts";
import { estimateCost } from "./pricing.ts";
import type { PricingTable } from "./pricing.ts";
import { validateCaps } from "./policy.ts";
import type { PolicyConfig, RatePolicy } from "./policy.ts";
import type { ReservationRow, StateStore } from "./state.ts";

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export type ReservationRequest = ReservationRow;

export interface Reservation {
  attemptId: string;
  reservedMicros: Micros;
  scope: string;
  utcDay: string;
}

export interface VerifiedUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  providerRequestId: string | null;
}

export interface Limits {
  reserveAttempt(request: ReservationRequest): Promise<Reservation>;
  settleAttempt(id: string, usage: VerifiedUsage): Promise<void>;
  retainUnknownReservation(id: string, reason: string): Promise<void>;
  consumeRateLimit(key: string, policy: RatePolicy, now: number): Promise<void>;
}

/** Capped exponential backoff for the n-th failure (1-based) of one provider. */
export function backoffDelay(policy: PolicyConfig, failureNumber: number, retryAfterMs: number | null): number {
  const delays = policy.retry.delaysMs;
  const index = Math.min(Math.max(failureNumber - 1, 0), delays.length - 1);
  const base = Math.min(delays[index] ?? policy.retry.maxDelayMs, policy.retry.maxDelayMs);
  if (retryAfterMs !== null && retryAfterMs > base) return Math.min(retryAfterMs, policy.retry.maxRetryAfterMs);
  return base;
}

export class StoreLimits implements Limits {
  private readonly store: StateStore;
  private readonly pricing: PricingTable | null;
  private readonly now: () => number;

  constructor(store: StateStore, pricing: PricingTable | null, now: () => number) {
    this.store = store;
    this.pricing = pricing;
    this.now = now;
  }

  async reserveAttempt(request: ReservationRequest): Promise<Reservation> {
    if (request.charge) validateCaps(request.requestLimit, request.dollarLimitMicros);
    if (!Number.isSafeInteger(request.reservedMicros) || request.reservedMicros < 0) {
      throw new KernelError("RESERVATION_INVALID", "Reservation amount is invalid.", 503);
    }
    const outcome = await this.store.reserveAttempt(request);
    switch (outcome) {
      case "ADMITTED":
        return { attemptId: request.attemptId, reservedMicros: request.charge ? request.reservedMicros : 0, scope: request.scope, utcDay: request.utcDay };
      case "REQUEST_CAP":
        throw new KernelError("BUDGET_REQUEST_CAP", "The daily LIVE request cap is reached. Try again after the UTC day ends.", 429);
      case "DOLLAR_CAP":
        throw new KernelError("BUDGET_DOLLAR_CAP", "The daily LIVE spending cap is reached. Try again after the UTC day ends.", 429);
      case "INCIDENT":
        throw new KernelError("LIVE_INCIDENT", "LIVE is disabled after usage exceeded a configured bound. An operator must review it.", 503);
      case "FENCED":
        throw new KernelError("LEASE_LOST", "Another request now holds this run. Retry shortly.", 409, true);
    }
  }

  async settleAttempt(id: string, usage: VerifiedUsage): Promise<void> {
    if (!this.pricing) throw new KernelError("PRICING_MISSING", "No pricing table is loaded.", 503);
    const attempt = await this.store.getAttempt(id);
    if (!attempt) throw new KernelError("NOT_FOUND", "Attempt not found.", 404);
    const cost = estimateCost(this.pricing, usage.model, usage.inputTokens, usage.outputTokens);
    await this.store.settleAttempt(
      {
        attemptId: id,
        status: cost > attempt.reservedMicros ? "OVER_BOUND" : "SUCCEEDED",
        settledMicros: cost,
        providerRequestId: usage.providerRequestId,
      },
      this.now()
    );
  }

  async retainUnknownReservation(id: string, _reason: string): Promise<void> {
    await this.store.settleAttempt({ attemptId: id, status: "UNKNOWN", settledMicros: null, providerRequestId: null }, this.now());
  }

  async consumeRateLimit(key: string, policy: RatePolicy, now: number): Promise<void> {
    const windowStart = Math.floor(now / policy.windowMs) * policy.windowMs;
    const keyHash = await sha256(`rate:${key}`);
    const result = await this.store.consumeRateLimit(keyHash, windowStart, policy.limit, windowStart + policy.windowMs);
    if (!result.allowed) {
      throw new KernelError("RATE_LIMITED", "Too many requests. Wait and try again.", 429, true);
    }
  }
}
