// Shared test harness: injected clock, IDs, stores, runner construction,
// fake transports, and crash simulation. No network is ever used.

import { join } from "node:path";
import type { Json } from "../../kernel/contracts.ts";
import { sha256 } from "../../kernel/contracts.ts";
import { MemoryStateStore } from "../../kernel/store-memory.ts";
import { D1StateStore } from "../../kernel/store-d1.ts";
import { SqliteD1Database } from "../../node/d1-sqlite.ts";
import { ROOT, demoDir, loadDemo, loadPolicyFile, readJson } from "../../node/demo-loader.ts";
import type { PolicyConfig } from "../../kernel/policy.ts";
import type { PricingTable } from "../../kernel/pricing.ts";
import { ReplayProvider } from "../../kernel/provider-replay.ts";
import { OpenAIProvider } from "../../kernel/provider-openai.ts";
import { AnthropicProvider } from "../../kernel/provider-anthropic.ts";
import type { ModelProvider } from "../../kernel/provider.ts";
import { StaticToolRegistry } from "../../kernel/tools.ts";
import { KernelRunner } from "../../kernel/workflow.ts";
import type { AdvanceResult, DemoDefinition, LiveProviders, Timers } from "../../kernel/workflow.ts";
import type { Actor, Clock, IdGenerator, RunRecord, StateStore } from "../../kernel/state.ts";
import type { Role } from "../../kernel/contracts.ts";

export const START = Date.UTC(2026, 10, 29, 12, 0, 0);

export class FakeClock implements Clock {
  t: number;
  constructor(t = START) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class SeqIds implements IdGenerator {
  private n = 0;
  next(prefix: string): string {
    this.n += 1;
    return `${prefix}_${String(this.n).padStart(6, "0")}`;
  }
}

export type StoreKind = "memory" | "d1";
export const STORE_KINDS: readonly StoreKind[] = ["memory", "d1"];

export function makeStore(kind: StoreKind, clock: Clock): { store: StateStore; d1: SqliteD1Database | null; memory: MemoryStateStore | null } {
  if (kind === "memory") {
    const memory = new MemoryStateStore(clock);
    return { store: memory, d1: null, memory };
  }
  const d1 = SqliteD1Database.withMigrations([join(ROOT, "migrations", "0001_initial.sql")]);
  return { store: new D1StateStore(d1), d1, memory: null };
}

let sessionSeq = 0;
export async function makeActor(store: StateStore, clock: Clock, role: Role): Promise<Actor> {
  sessionSeq += 1;
  const id = `ses_${role}_${String(sessionSeq).padStart(4, "0")}`;
  const expiresAt = clock.now() + 4 * 3600_000;
  await store.createSession({
    id,
    tokenHash: await sha256(`token-${id}`),
    role,
    csrfHash: await sha256(`csrf-${id}`),
    createdAt: clock.now(),
    expiresAt,
    revokedAt: null,
  });
  return { sessionId: id, role, expiresAt };
}

/** Test-only price table. These values are placeholders for tests, not real prices. */
export function testPricing(overrides: Partial<PricingTable> = {}): PricingTable {
  return {
    schemaVersion: 1,
    version: "test-prices-1",
    verifiedAt: null,
    models: {
      "test-primary-model": {
        sourceUrl: "https://example.invalid/test-pricing",
        inputMicrosPerMillion: 2_000_000,
        outputMicrosPerMillion: 8_000_000,
        maxBillableInputTokens: 8000,
        maxBillableOutputTokens: 1024,
        validUntil: "2099-01-01",
        billingMode: "standard-text",
      },
      "test-fallback-model": {
        sourceUrl: "https://example.invalid/test-pricing",
        inputMicrosPerMillion: 1_000_000,
        outputMicrosPerMillion: 4_000_000,
        maxBillableInputTokens: 8000,
        maxBillableOutputTokens: 1024,
        validUntil: "2099-01-01",
        billingMode: "standard-text",
      },
    },
    ...overrides,
  };
}

/** Reservation for one primary attempt with 512 output tokens: 8000*2 + 512*8 = 20096 micros. */
export const PRIMARY_RESERVATION = 20_096;
export const FALLBACK_RESERVATION = 10_048;

let demoCache: DemoDefinition | null = null;
export async function templateDemo(): Promise<DemoDefinition> {
  if (!demoCache) demoCache = await loadDemo("_template");
  return demoCache;
}

export function policy(overrides: (p: PolicyConfig) => void = () => {}): PolicyConfig {
  const p = structuredClone(loadPolicyFile());
  p.live.enabled = true;
  overrides(p);
  return p;
}

export type FetchStep = (url: string, init: RequestInit) => Promise<Response> | Response;

/** A scripted fetch: each call consumes the next step; extra calls fail the test. */
export class ScriptedFetch {
  readonly steps: FetchStep[];
  calls: { url: string; body: string }[] = [];
  constructor(steps: FetchStep[] = []) {
    this.steps = [...steps];
  }
  get fn(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      this.calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      const step = this.steps.shift();
      if (!step) throw new Error("Unexpected provider request in test.");
      return step(url, init ?? {});
    }) as typeof fetch;
  }
}

export const throwingFetch: typeof fetch = (async () => {
  throw new Error("Network transport must not be invoked.");
}) as typeof fetch;

export function openaiOk(value: unknown, usage = { input_tokens: 900, output_tokens: 200 }): FetchStep {
  return () =>
    new Response(
      JSON.stringify({
        id: "resp_test",
        model: "test-primary-model",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] }],
        usage,
      }),
      { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_test_openai" } }
    );
}

export function anthropicOk(value: unknown, usage = { input_tokens: 800, output_tokens: 150 }): FetchStep {
  return () =>
    new Response(
      JSON.stringify({
        id: "msg_test",
        model: "test-fallback-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(value) }],
        usage,
      }),
      { status: 200, headers: { "content-type": "application/json", "request-id": "req_test_anthropic" } }
    );
}

export function status(code: number, body = "{}", headers: Record<string, string> = {}): FetchStep {
  return () => new Response(body, { status: code, headers });
}

export function timeout(): FetchStep {
  return () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
}

export const noTimers: Timers = { setTimeout: () => 0, clearTimeout: () => {} };

export interface Rig {
  clock: FakeClock;
  ids: SeqIds;
  store: StateStore;
  d1: SqliteD1Database | null;
  memory: MemoryStateStore | null;
  demo: DemoDefinition;
  runner: KernelRunner;
  fetch: ScriptedFetch;
  policy: PolicyConfig;
  pricing: PricingTable | null;
}

export interface RigOptions {
  store?: StoreKind;
  live?: "openai-anthropic" | "openai-only" | "none";
  pricing?: PricingTable | null;
  fetchSteps?: FetchStep[];
  policy?: (p: PolicyConfig) => void;
  storeOverride?: (s: StateStore) => StateStore;
  clock?: FakeClock;
  ids?: SeqIds;
  sharedStore?: StateStore;
  liveEnabled?: boolean;
  transport?: typeof fetch;
}

export async function makeRig(opts: RigOptions = {}): Promise<Rig> {
  const clock = opts.clock ?? new FakeClock();
  const ids = opts.ids ?? new SeqIds();
  const made = opts.sharedStore ? { store: opts.sharedStore, d1: null, memory: null } : makeStore(opts.store ?? "memory", clock);
  const store = opts.storeOverride ? opts.storeOverride(made.store) : made.store;
  const demo = await templateDemo();
  const fetch = new ScriptedFetch(opts.fetchSteps ?? []);
  const transport = opts.transport ?? fetch.fn;
  const pol = policy(opts.policy);
  const pricing = opts.pricing === undefined ? testPricing() : opts.pricing;
  let live: LiveProviders | null = null;
  const liveKind = opts.live ?? "openai-anthropic";
  if (liveKind !== "none") {
    const primary: ModelProvider = new OpenAIProvider({ apiKey: "sk-test-placeholder-not-a-key", model: "test-primary-model" }, transport, () => clock.now());
    const fallback: ModelProvider | null =
      liveKind === "openai-anthropic"
        ? new AnthropicProvider({ apiKey: "sk-ant-test-placeholder-not-a-key", model: "test-fallback-model" }, transport, () => clock.now())
        : null;
    live = { primary, fallback };
  }
  const tools = new StaticToolRegistry();
  demo.registerTools(tools);
  const runner = new KernelRunner({
    store,
    demo: demo.runtime,
    clock,
    ids,
    policy: pol,
    replay: new ReplayProvider(demo.fixtures, demo.fixtureContext),
    live,
    pricing,
    tools,
    liveEnabled: opts.liveEnabled ?? true,
    timers: noTimers,
  });
  return { clock, ids, store, d1: made.d1, memory: made.memory, demo, runner, fetch, policy: pol, pricing };
}

export function example(demo: DemoDefinition, id: string): Json {
  const ex = demo.examples.get(id);
  if (!ex) throw new Error(`missing example ${id}`);
  return ex;
}

/** The authored extraction for an example, used as a LIVE provider reply in tests. */
export function fixtureValueFor(demo: DemoDefinition, documentId: string): Json {
  for (const f of demo.fixtures) {
    const v = f.response.value as { documentId?: string };
    if (v && v.documentId === documentId) return f.response.value;
  }
  throw new Error(`no fixture for ${documentId}`);
}

let keySeq = 0;
export function idemKey(): string {
  keySeq += 1;
  return `test-key-${String(keySeq).padStart(6, "0")}`;
}

/** Advance until the run waits for approval, finishes, dead-letters, or needs time. */
export async function drive(rig: Rig, actor: Actor, runId: string, maxSteps = 30): Promise<AdvanceResult> {
  let last: AdvanceResult | null = null;
  for (let i = 0; i < maxSteps; i += 1) {
    last = await rig.runner.advance(actor, runId);
    const s = last.run.state;
    if (s !== "RUNNING" && s !== "CREATED") return last;
    if (last.retryAfterMs !== null && last.retryAfterMs > 0) return last;
  }
  if (!last) throw new Error("no advance");
  return last;
}

/** Drive, waiting out backoff on the fake clock. */
export async function driveWithClock(rig: Rig, actor: Actor, runId: string, maxSteps = 60): Promise<AdvanceResult> {
  let last: AdvanceResult | null = null;
  for (let i = 0; i < maxSteps; i += 1) {
    last = await rig.runner.advance(actor, runId);
    const s = last.run.state;
    if (s !== "RUNNING" && s !== "CREATED") return last;
    if (last.retryAfterMs !== null && last.retryAfterMs > 0) rig.clock.advance(last.retryAfterMs);
  }
  if (!last) throw new Error("no advance");
  return last;
}

export async function createReplayRun(rig: Rig, actor: Actor, exampleId: string): Promise<RunRecord> {
  const { run } = await rig.runner.create(actor, { mode: "REPLAY", input: example(rig.demo, exampleId) }, idemKey());
  return run;
}

export async function createLiveRun(rig: Rig, actor: Actor, exampleId: string): Promise<RunRecord> {
  const { run } = await rig.runner.create(actor, { mode: "LIVE", input: example(rig.demo, exampleId) }, idemKey());
  return run;
}

export class SimulatedCrash extends Error {
  constructor() {
    super("simulated process crash");
    this.name = "SimulatedCrash";
  }
}

/**
 * Wrap a store so the process "dies" at a chosen call: the call either runs
 * and then crashes (after) or crashes without running (before). Every later
 * call through this wrapper also fails, as a dead process makes no calls.
 */
export function crashingStore(inner: StateStore, method: keyof StateStore, when: "before" | "after", occurrence = 1): StateStore {
  let seen = 0;
  let dead = false;
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (dead) throw new SimulatedCrash();
        if (prop === method) {
          seen += 1;
          if (seen === occurrence) {
            dead = true;
            if (when === "after") await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            throw new SimulatedCrash();
          }
        }
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  });
}

export function firstExample(_demo: DemoDefinition, tag: string, split: "release" | "calibration" = "release"): string {
  // Example ids are numbered by case kind, in generator order, within each split.
  const config = readJson(join(demoDir("_template"), "data", "generator.json")) as { splits: Record<string, Record<string, number>> };
  const counts = config.splits[split] ?? {};
  const order = ["normal", "missing-field", "mismatch", "injection", "invalid-evidence", "invalid-output", "provider-failure"];
  const prefix = split === "release" ? "doc_rel_" : "doc_cal_";
  let index = 1;
  for (const kind of order) {
    if (kind === tag) return `${prefix}${String(index).padStart(3, "0")}`;
    index += counts[kind] ?? 0;
  }
  throw new Error(`unknown tag ${tag}`);
}

/** Poll a condition using macrotask waits (Web Crypto resolves outside microtasks). */
export async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
