// HTTP test helpers: build the app over a chosen store and drive it with a
// cookie- and CSRF-aware client. All requests stay in process.

import { createApp } from "../../kernel/http.ts";
import type { App, ProviderSecrets } from "../../kernel/http.ts";
import { randomToken } from "../../kernel/auth.ts";
import { formatLog } from "../../kernel/tracing.ts";
import type { PolicyConfig } from "../../kernel/policy.ts";
import type { PricingTable } from "../../kernel/pricing.ts";
import type { StateStore } from "../../kernel/state.ts";
import type { KernelRunner } from "../../kernel/workflow.ts";
import { FakeClock, SeqIds, makeStore, noTimers, policy, templateDemo, testPricing } from "./harness.ts";
import type { StoreKind } from "./harness.ts";
import type { SqliteD1Database } from "../../node/d1-sqlite.ts";
import type { MemoryStateStore } from "../../kernel/store-memory.ts";

/** Count stored runs directly, bypassing the API. */
export function countRuns(t: TestApp): number {
  if (t.d1) return Number((t.d1.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n);
  const internal = t.memory as unknown as { runs: Map<string, unknown> };
  return internal.runs.size;
}

export const ORIGIN = "https://demo.test";

export interface TestApp {
  app: App;
  runner: KernelRunner;
  store: StateStore;
  d1: SqliteD1Database | null;
  memory: MemoryStateStore | null;
  clock: FakeClock;
  logs: string[];
  passcodes: { operator: string; approver: string };
  live: { enabled: boolean; reasons: string[] };
}

export async function makeTestApp(
  opts: {
    store?: StoreKind;
    policy?: (p: PolicyConfig) => void;
    transport?: typeof fetch;
    secrets?: Partial<ProviderSecrets>;
    pricing?: PricingTable | null;
    basePath?: string;
  } = {}
): Promise<TestApp> {
  const clock = new FakeClock();
  const ids = new SeqIds();
  const made = makeStore(opts.store ?? "memory", clock);
  const logs: string[] = [];
  const passcodes = { operator: `op-${randomToken(18)}`, approver: `ap-${randomToken(18)}` };
  const built = createApp({
    store: made.store,
    demo: await templateDemo(),
    policy: policy(opts.policy),
    pricing: opts.pricing === undefined ? testPricing() : opts.pricing,
    env: {
      basePath: opts.basePath ?? "",
      operatorPasscode: passcodes.operator,
      approverPasscode: passcodes.approver,
      ipHashKey: "test-ip-hash-key-0123456789",
    },
    secrets: { liveFlag: false, ...opts.secrets },
    transport:
      opts.transport ??
      ((async () => {
        throw new Error("Network transport must not be invoked.");
      }) as typeof fetch),
    clock,
    ids,
    logger: (e) => logs.push(formatLog(e)),
    timers: noTimers,
  });
  return { app: built.app, runner: built.runner, store: made.store, d1: made.d1, memory: made.memory, clock, logs, passcodes, live: built.live };
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
  text: string;
}

let keySeq = 0;

export class Client {
  readonly t: TestApp;
  readonly ip: string;
  readonly origin: string;
  cookie: string | null = null;
  csrf: string | null = null;
  readonly base: string;

  constructor(t: TestApp, opts: { ip?: string; origin?: string; base?: string } = {}) {
    this.t = t;
    this.ip = opts.ip ?? "203.0.113.10";
    this.origin = opts.origin ?? ORIGIN;
    this.base = opts.base ?? "";
  }

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (method !== "GET") {
      if (!("origin" in h)) h.origin = this.origin;
      if (this.csrf && !("x-csrf-token" in h)) h["x-csrf-token"] = this.csrf;
    }
    if (body !== undefined) h["content-type"] = "application/json";
    const request = new Request(`${ORIGIN}${this.base}${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const res = await this.t.app.handle(request, this.ip);
    const text = await res.text();
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const m = /^pow_session=([^;]*)/.exec(setCookie);
      this.cookie = m && m[1] ? `pow_session=${m[1]}` : null;
    }
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (typeof parsed.csrfToken === "string") this.csrf = parsed.csrfToken;
    return { status: res.status, body: parsed, headers: res.headers, text };
  }

  async start(): Promise<Reply> {
    return this.req("GET", "/api/session");
  }

  async login(role: "operator" | "approver", passcode?: string): Promise<Reply> {
    return this.req("POST", "/api/session/login", { role, passcode: passcode ?? this.t.passcodes[role] });
  }

  async createReplay(exampleId: string, key?: string): Promise<Reply> {
    keySeq += 1;
    return this.req("POST", "/api/runs", { mode: "REPLAY", exampleId }, { "idempotency-key": key ?? `http-key-${String(keySeq).padStart(6, "0")}` });
  }

  async advanceUntilIdle(runId: string, max = 20): Promise<Reply> {
    let last: Reply | null = null;
    for (let i = 0; i < max; i += 1) {
      last = await this.req("POST", `/api/runs/${runId}/advance`);
      if (last.status !== 202) return last;
      const wait = last.body.retryAfterMs;
      if (typeof wait === "number" && wait > 0) this.t.clock.advance(wait);
    }
    if (!last) throw new Error("no reply");
    return last;
  }
}

export function errorCode(reply: Reply): string | undefined {
  return (reply.body.error as { code?: string } | undefined)?.code;
}
