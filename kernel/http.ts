// API routing, boundary validation, authorization, rate limits, and status mapping.
// All responses are JSON. Error bodies use the ApiError shape and never include
// upstream provider bodies, headers, keys, cookies, or document text.

import {
  KernelError,
  MAX_BODY_BYTES,
  defineContract,
  issuesToFieldErrors,
  jsonValue,
  literal,
  obj,
  oneOf,
  parseJsonBody,
  str,
} from "./contracts.ts";
import type { Json, Mode, Role } from "./contracts.ts";
import { DecisionBodyContract } from "./approvals.ts";
import {
  SESSION_COOKIE,
  SessionService,
  clearedSessionCookie,
  hashClientAddress,
  parseCookies,
  passcodeConfigured,
  sessionCookie,
  verifyPasscode,
} from "./auth.ts";
import { StoreLimits } from "./limits.ts";
import type { PolicyConfig, RatePolicy } from "./policy.ts";
import type { PricingTable } from "./pricing.ts";
import { resolvePrice } from "./pricing.ts";
import type { ApprovalRecord, Actor, Clock, IdGenerator, RunRecord, SessionRecord, StateStore } from "./state.ts";
import { scrubText } from "./tracing.ts";
import type { Logger } from "./tracing.ts";
import { KernelRunner } from "./workflow.ts";
import type { DemoDefinition, Timers } from "./workflow.ts";
import { OpenAIProvider } from "./provider-openai.ts";
import { AnthropicProvider } from "./provider-anthropic.ts";
import { ReplayProvider } from "./provider-replay.ts";
import { StaticToolRegistry } from "./tools.ts";

export const REPLAY_BANNER = "REPLAY: recorded or authored fixture; no model API calls";

export interface ApiError {
  error: { code: string; message: string; retryable: boolean; fieldErrors?: Record<string, string> };
  requestId: string;
}

export interface AppEnv {
  basePath: string;
  operatorPasscode?: string;
  approverPasscode?: string;
  ipHashKey?: string;
  /** Expected Origin for mutations; defaults to the request URL origin. */
  allowedOrigin?: string;
}

export interface AppDeps {
  runner: KernelRunner;
  demo: DemoDefinition;
  store: StateStore;
  clock: Clock;
  ids: IdGenerator;
  policy: PolicyConfig;
  env: AppEnv;
  logger: Logger;
}

const API_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

const CreateRunBody = defineContract<{ mode: Mode; exampleId?: string; input?: Json }>("create-run-body", 1, (value, path, issues) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push({ path, code: "type", message: "Expected an object." });
    return;
  }
  const mode = (value as Record<string, unknown>).mode;
  if (mode === "REPLAY") {
    obj({ mode: literal("REPLAY"), exampleId: str({ min: 1, max: 64, pattern: /^[A-Za-z0-9_-]+$/ }) })(value, path, issues);
  } else if (mode === "LIVE") {
    obj({ mode: literal("LIVE"), input: jsonValue({ maxDepth: 6 }) })(value, path, issues);
  } else {
    issues.push({ path: `${path}/mode`, code: "enum", message: "Choose REPLAY or LIVE." });
  }
});

const LoginBody = defineContract<{ role: "operator" | "approver"; passcode: string }>(
  "login-body",
  1,
  obj({ role: oneOf(["operator", "approver"]), passcode: str({ min: 1, max: 256 }) })
);

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, ...extra } });
}

function safeRun(run: RunRecord): Record<string, Json> {
  return {
    id: run.id,
    demoId: run.demoId,
    mode: run.mode,
    state: run.state,
    nextStepIndex: run.nextStepIndex,
    version: run.version,
    deadLetterCode: run.deadLetterCode,
    deadLetterReason: run.deadLetterReason,
    resumeAfter: run.resumeAfter,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    expiresAt: run.expiresAt,
    input: run.input,
    output: run.output,
    versions: run.versions,
  };
}

function safeApproval(a: ApprovalRecord | null, includeProposal: boolean): Json {
  if (!a) return null;
  return {
    id: a.id,
    runId: a.runId,
    revision: a.revision,
    state: a.state,
    proposalHash: a.proposalHash,
    proposal: includeProposal ? a.proposal : null,
    reason: a.reason,
    createdAt: a.createdAt,
    decidedAt: a.decidedAt,
  };
}

interface Ctx {
  requestId: string;
  request: Request;
  url: URL;
  path: string;
  clientKey: string;
  session: { record: SessionRecord; actor: Actor; csrfToken: string } | null;
  setCookie: string | null;
}

export function liveStartupCheck(
  flags: { liveFlag: boolean; keys: { openai: boolean; anthropic: boolean }; models: { primary: string | null; fallback: string | null } },
  policy: PolicyConfig,
  pricing: PricingTable | null,
  now: number
): { enabled: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!flags.liveFlag) reasons.push("LIVE_ENABLED is not true");
  if (!policy.live.enabled) reasons.push("policy.live.enabled is false");
  if (!flags.keys.openai && !flags.keys.anthropic) reasons.push("no provider secret is configured");
  if (!flags.models.primary) reasons.push("no primary model is configured");
  for (const model of [flags.models.primary, flags.models.fallback]) {
    if (!model) continue;
    try {
      resolvePrice(pricing, model, now);
    } catch (error) {
      reasons.push(`pricing unavailable for a configured model (${error instanceof KernelError ? error.code : "PRICING_INVALID"})`);
    }
  }
  if (policy.live.requestLimitPerDay < 1 || policy.live.dollarLimitMicrosPerDay < 1) reasons.push("daily caps are zero");
  return { enabled: reasons.length === 0, reasons };
}

export class App {
  private readonly deps: AppDeps;
  private readonly sessions: SessionService;
  private readonly limits: StoreLimits;

  constructor(deps: AppDeps) {
    this.deps = deps;
    this.sessions = new SessionService(deps.store, deps.clock, deps.ids, deps.policy.sessionTtlMs);
    this.limits = new StoreLimits(deps.store, null, () => deps.clock.now());
  }

  async handle(request: Request, clientAddress: string | null): Promise<Response> {
    const started = this.deps.clock.now();
    const requestId = this.deps.ids.next("req");
    const url = new URL(request.url);
    const base = this.deps.env.basePath;
    const route = base === "" ? url.pathname : url.pathname.startsWith(`${base}/`) ? url.pathname.slice(base.length) : "";
    let status = 500;
    let code: string | undefined;
    try {
      const ctx: Ctx = {
        requestId,
        request,
        url,
        path: route,
        clientKey: await this.clientKey(clientAddress),
        session: null,
        setCookie: null,
      };
      const response = await this.route(ctx);
      status = response.status;
      return response;
    } catch (error) {
      const err = this.toKernelError(error);
      status = err.status;
      code = err.code;
      const body: ApiError = {
        error: { code: err.code, message: err.message, retryable: err.retryable, ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) },
        requestId,
      };
      const extra: Record<string, string> = {};
      if (err.status === 429) extra["retry-after"] = "60";
      return json(err.status, body, extra);
    } finally {
      this.deps.logger({
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        event: "api_request",
        requestId,
        route: routeLabel(route),
        status,
        ...(code ? { code } : {}),
        durationMs: this.deps.clock.now() - started,
      });
    }
  }

  private toKernelError(error: unknown): KernelError {
    if (error instanceof KernelError) {
      // Messages are authored in this repository; scrub anyway as a second line of defense.
      return new KernelError(error.code, scrubText(error.message, 300), error.status, error.retryable, error.fieldErrors);
    }
    return new KernelError("INTERNAL", "An internal error occurred.", 500, true);
  }

  private async clientKey(address: string | null): Promise<string> {
    const key = this.deps.env.ipHashKey;
    if (!key || key.length < 16) throw new KernelError("SERVER_MISCONFIGURED", "The deployment is missing required configuration.", 503);
    return hashClientAddress(address ?? "unknown", this.deps.clock.now(), key);
  }

  private async rate(name: keyof PolicyConfig["rateLimits"], key: string): Promise<void> {
    const policy: RatePolicy = this.deps.policy.rateLimits[name];
    await this.limits.consumeRateLimit(`${name}:${key}`, policy, this.deps.clock.now());
  }

  private async loadSession(ctx: Ctx): Promise<void> {
    const token = parseCookies(ctx.request.headers.get("cookie"))[SESSION_COOKIE];
    ctx.session = await this.sessions.resolve(token);
  }

  private requireSession(ctx: Ctx): { record: SessionRecord; actor: Actor; csrfToken: string } {
    if (!ctx.session) throw new KernelError("SESSION_REQUIRED", "A session is required. Reload the page.", 401);
    return ctx.session;
  }

  private async requireMutation(ctx: Ctx): Promise<{ record: SessionRecord; actor: Actor; csrfToken: string }> {
    const session = this.requireSession(ctx);
    const origin = ctx.request.headers.get("origin");
    const expected = this.deps.env.allowedOrigin ?? ctx.url.origin;
    if (origin !== expected) throw new KernelError("ORIGIN_MISMATCH", "The request origin is not allowed.", 403);
    await this.sessions.checkCsrf(session.record, ctx.request.headers.get("x-csrf-token"));
    return session;
  }

  private async readRateLimited(ctx: Ctx): Promise<{ record: SessionRecord; actor: Actor; csrfToken: string }> {
    const session = this.requireSession(ctx);
    await this.rate("advanceRead", `session:${session.record.id}`);
    await this.rate("advanceRead", `ip:${ctx.clientKey}`);
    return session;
  }

  private async route(ctx: Ctx): Promise<Response> {
    const method = ctx.request.method.toUpperCase();
    const p = ctx.path;
    if (!p.startsWith("/api/")) throw new KernelError("NOT_FOUND", "Not found.", 404);
    await this.loadSession(ctx);

    if (p === "/api/session" && method === "GET") return this.getSession(ctx);
    if (p === "/api/session/login" && method === "POST") return this.login(ctx);
    if (p === "/api/session/logout" && method === "POST") return this.logout(ctx);
    if (p === "/api/demo" && method === "GET") return this.getDemo(ctx);
    if (p === "/api/runs" && method === "POST") return this.createRun(ctx);
    if (p === "/api/approvals" && method === "GET") return this.listApprovals(ctx);
    let m = /^\/api\/approvals\/([A-Za-z0-9_-]{1,80})\/decision$/.exec(p);
    if (m && method === "POST") return this.decide(ctx, m[1] as string);
    m = /^\/api\/runs\/([A-Za-z0-9_-]{1,80})(\/advance|\/resume|\/traces|\/downstream)?$/.exec(p);
    if (m) {
      const id = m[1] as string;
      const sub = m[2] ?? "";
      if (sub === "" && method === "GET") return this.getRun(ctx, id);
      if (sub === "/advance" && method === "POST") return this.advance(ctx, id);
      if (sub === "/resume" && method === "POST") return this.resume(ctx, id);
      if (sub === "/traces" && method === "GET") return this.traces(ctx, id);
      if (sub === "/downstream" && method === "GET") return this.downstream(ctx, id);
    }
    throw new KernelError("NOT_FOUND", "Not found.", 404);
  }

  private async getSession(ctx: Ctx): Promise<Response> {
    let session = ctx.session;
    const headers: Record<string, string> = {};
    if (!session) {
      await this.rate("sessionCreate", `ip:${ctx.clientKey}`);
      const issued = await this.sessions.issue("visitor");
      // Opportunistic, bounded cleanup of expired rows; failures never block the request.
      try {
        await this.deps.store.cleanupExpired(this.deps.clock.now(), 25);
      } catch {
        // Cleanup also runs through the documented operator command.
      }
      session = { record: issued.record, actor: issued.actor, csrfToken: issued.csrfToken };
      headers["set-cookie"] = sessionCookie(issued.token, this.deps.env.basePath, Math.floor(this.deps.policy.sessionTtlMs / 1000));
    }
    return json(200, { role: session.actor.role, csrfToken: session.csrfToken, expiresAt: session.actor.expiresAt, requestId: ctx.requestId }, headers);
  }

  private async login(ctx: Ctx): Promise<Response> {
    const session = await this.requireMutation(ctx);
    await this.rate("login", `ip:${ctx.clientKey}`);
    const body = this.validate(LoginBody, await parseJsonBody(ctx.request, MAX_BODY_BYTES));
    const expected = body.role === "operator" ? this.deps.env.operatorPasscode : this.deps.env.approverPasscode;
    if (!passcodeConfigured(expected)) {
      throw new KernelError("LOGIN_UNAVAILABLE", "Sign-in for this role is not configured on this deployment.", 503);
    }
    const ok = await verifyPasscode(body.passcode, expected);
    if (!ok) {
      throw new KernelError("INVALID_CREDENTIALS", "The passcode is not correct.", 401, false, { "/passcode": "The passcode is not correct." });
    }
    // Rotate: revoke the anonymous session and issue a new one with the role.
    await this.sessions.revoke(session.record);
    const issued = await this.sessions.issue(body.role as Role);
    return json(
      200,
      { role: issued.actor.role, csrfToken: issued.csrfToken, expiresAt: issued.actor.expiresAt, requestId: ctx.requestId },
      { "set-cookie": sessionCookie(issued.token, this.deps.env.basePath, Math.floor(this.deps.policy.sessionTtlMs / 1000)) }
    );
  }

  private async logout(ctx: Ctx): Promise<Response> {
    const session = await this.requireMutation(ctx);
    await this.sessions.revoke(session.record);
    return json(200, { ok: true, requestId: ctx.requestId }, { "set-cookie": clearedSessionCookie(this.deps.env.basePath) });
  }

  private async getDemo(ctx: Ctx): Promise<Response> {
    await this.readRateLimited(ctx);
    const { demo, runner } = this.deps;
    return json(200, {
      id: demo.id,
      title: demo.title,
      disclaimer: demo.disclaimer,
      banner: REPLAY_BANNER,
      defaultMode: "REPLAY",
      liveAvailable: runner.liveAvailable(),
      examples: demo.featured,
      versions: demo.runtime.versions,
      workflow: demo.runtime.workflow.steps.map((s) => ({ id: s.id, kind: s.kind })),
      requestId: ctx.requestId,
    });
  }

  private validate<T>(contract: { validate(v: unknown): { ok: true; value: T } | { ok: false; issues: { path: string; code: string; message: string }[] } }, value: unknown): T {
    const r = contract.validate(value);
    if (!r.ok) throw new KernelError("VALIDATION_FAILED", "The request is not valid.", 422, false, issuesToFieldErrors(r.issues));
    return r.value;
  }

  private async createRun(ctx: Ctx): Promise<Response> {
    const session = await this.requireMutation(ctx);
    const key = ctx.request.headers.get("idempotency-key");
    if (!key) throw new KernelError("IDEMPOTENCY_KEY_REQUIRED", "An Idempotency-Key header is required.", 400);
    await this.rate("createRun", `session:${session.record.id}`);
    await this.rate("createRun", `ip:${ctx.clientKey}`);
    const body = this.validate(CreateRunBody, await parseJsonBody(ctx.request, MAX_BODY_BYTES));
    let input: Json;
    if (body.mode === "REPLAY") {
      const ex = this.deps.demo.examples.get(body.exampleId ?? "");
      if (!ex) {
        throw new KernelError("EXAMPLE_UNKNOWN", "Choose one of the listed synthetic examples.", 422, false, {
          "/exampleId": "Choose one of the listed synthetic examples.",
        });
      }
      input = ex;
      if (session.actor.role === "visitor") await this.rate("replayCreatesPerDay", "deployment");
    } else {
      input = body.input ?? null;
    }
    const result = await this.deps.runner.create(session.actor, { mode: body.mode, input }, key);
    return json(result.created ? 201 : 200, { run: safeRun(result.run), created: result.created, requestId: ctx.requestId });
  }

  private async runView(actor: Actor, run: RunRecord): Promise<Record<string, Json>> {
    const { store, demo } = this.deps;
    const steps = await store.getSteps(run.id);
    const approval = await store.getApprovalForRun(run.id);
    return {
      run: safeRun(run),
      banner: run.mode === "REPLAY" ? REPLAY_BANNER : "LIVE: model API calls under daily caps",
      workflow: demo.runtime.workflow.steps.map((s) => ({ id: s.id, kind: s.kind })),
      steps: steps.map((s) => ({
        stepId: s.stepId,
        kind: s.kind,
        state: s.state,
        attemptCount: s.attemptCount,
        nextAttemptAt: s.nextAttemptAt,
        lastErrorCode: s.lastErrorCode,
        output: s.output,
      })),
      approval: safeApproval(approval, true),
      viewerRole: actor.role,
    };
  }

  private async getRun(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.readRateLimited(ctx);
    const run = await this.deps.runner.getVisibleRun(session.actor, id, "run:read");
    return json(200, { ...(await this.runView(session.actor, run)), requestId: ctx.requestId });
  }

  private async advance(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.requireMutation(ctx);
    await this.rate("advanceRead", `session:${session.record.id}`);
    await this.rate("advanceRead", `ip:${ctx.clientKey}`);
    const result = await this.deps.runner.advance(session.actor, id);
    const pending = result.run.state === "RUNNING" || result.run.state === "CREATED";
    return json(pending ? 202 : 200, {
      state: result.run.state,
      nextEligibleAt: result.nextEligibleAt,
      retryAfterMs: result.retryAfterMs,
      run: safeRun(result.run),
      requestId: ctx.requestId,
    });
  }

  private async resume(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.requireMutation(ctx);
    await this.rate("advanceRead", `session:${session.record.id}`);
    const result = await this.deps.runner.resume(session.actor, id);
    return json(202, {
      state: result.run.state,
      nextEligibleAt: result.nextEligibleAt,
      retryAfterMs: result.retryAfterMs,
      run: safeRun(result.run),
      requestId: ctx.requestId,
    });
  }

  private async traces(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.readRateLimited(ctx);
    const run = await this.deps.runner.getVisibleRun(session.actor, id, "run:read");
    const traces = await this.deps.store.getTraces(run.id);
    return json(200, { runId: run.id, mode: run.mode, traces, requestId: ctx.requestId });
  }

  private async downstream(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.readRateLimited(ctx);
    const run = await this.deps.runner.getVisibleRun(session.actor, id, "downstream:read");
    const record = await this.deps.store.getSimulatedRecord(run.id);
    return json(200, { runId: run.id, record, target: "demo-system", simulated: true, requestId: ctx.requestId });
  }

  private async listApprovals(ctx: Ctx): Promise<Response> {
    const session = await this.readRateLimited(ctx);
    const approvals = await this.deps.runner.queue.list(session.actor);
    return json(200, { approvals: approvals.map((a) => safeApproval(a, true)), requestId: ctx.requestId });
  }

  private async decide(ctx: Ctx, id: string): Promise<Response> {
    const session = await this.requireMutation(ctx);
    await this.rate("advanceRead", `session:${session.record.id}`);
    const body = this.validate(DecisionBodyContract, await parseJsonBody(ctx.request, MAX_BODY_BYTES));
    const approval = await this.deps.runner.queue.decide(session.actor, id, body.expectedRevision, body.decision, body.reason, body.proposalHash);
    const run = await this.deps.store.getRun(approval.runId);
    return json(200, { approval: safeApproval(approval, true), run: run ? safeRun(run) : null, requestId: ctx.requestId });
  }
}

function routeLabel(path: string): string {
  return path.replace(/\/(run|apr)_[A-Za-z0-9_-]+/g, "/:id").slice(0, 80);
}

// ---------------------------------------------------------------------------
// Composition: one function builds the app for the Worker, the local server, and tests.
// ---------------------------------------------------------------------------

export interface ProviderSecrets {
  liveFlag: boolean;
  openaiApiKey?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
}

export interface AppConfig {
  store: StateStore;
  demo: DemoDefinition;
  policy: PolicyConfig;
  pricing: PricingTable | null;
  env: AppEnv;
  secrets: ProviderSecrets;
  transport: typeof fetch;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  timers?: Timers;
}

export function createApp(cfg: AppConfig): { app: App; runner: KernelRunner; live: { enabled: boolean; reasons: string[] } } {
  const s = cfg.secrets;
  const now = () => cfg.clock.now();
  const openai = s.openaiApiKey && s.openaiModel ? new OpenAIProvider({ apiKey: s.openaiApiKey, model: s.openaiModel }, cfg.transport, now) : null;
  const anthropic =
    s.anthropicApiKey && s.anthropicModel ? new AnthropicProvider({ apiKey: s.anthropicApiKey, model: s.anthropicModel }, cfg.transport, now) : null;
  const primary = openai ?? anthropic;
  const fallback = openai && anthropic ? anthropic : null;
  const live = liveStartupCheck(
    {
      liveFlag: s.liveFlag,
      keys: { openai: Boolean(s.openaiApiKey), anthropic: Boolean(s.anthropicApiKey) },
      models: { primary: primary?.model ?? null, fallback: fallback?.model ?? null },
    },
    cfg.policy,
    cfg.pricing,
    cfg.clock.now()
  );
  const tools = new StaticToolRegistry();
  cfg.demo.registerTools(tools);
  const runner = new KernelRunner({
    store: cfg.store,
    demo: cfg.demo.runtime,
    clock: cfg.clock,
    ids: cfg.ids,
    policy: cfg.policy,
    replay: new ReplayProvider(cfg.demo.fixtures, cfg.demo.fixtureContext),
    live: primary ? { primary, fallback } : null,
    pricing: cfg.pricing,
    tools,
    liveEnabled: live.enabled,
    ...(cfg.timers ? { timers: cfg.timers } : {}),
  });
  const app = new App({ runner, demo: cfg.demo, store: cfg.store, clock: cfg.clock, ids: cfg.ids, policy: cfg.policy, env: cfg.env, logger: cfg.logger });
  return { app, runner, live };
}
