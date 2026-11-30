// Thin Cloudflare Pages Functions adapter. API paths under BASE_PATH go to the
// kernel app; everything else is served as a static asset. Secrets are read
// from Worker bindings by name and are never logged or returned.

import { createApp, REPLAY_BANNER } from "../kernel/http.ts";
import type { App } from "../kernel/http.ts";
import { D1StateStore } from "../kernel/store-d1.ts";
import { RandomIds, systemClock } from "../kernel/auth.ts";
import { consoleLogger } from "../kernel/tracing.ts";
import { loadPolicy } from "../kernel/policy.ts";
import { PricingTableContract } from "../kernel/pricing.ts";
import type { PricingTable } from "../kernel/pricing.ts";
import { DEMO_ID, createSelectedDemo, policy, pricing } from "../generated/selected-demo.ts";

interface Env {
  DB: D1Database;
  DEMO_ID?: string;
  BASE_PATH?: string;
  LIVE_ENABLED?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  OPERATOR_PASSCODE?: string;
  APPROVER_PASSCODE?: string;
  IP_HASH_KEY?: string;
  ALLOWED_ORIGIN?: string;
}

let cached: Promise<App> | null = null;

async function build(env: Env): Promise<App> {
  const pricingCheck = PricingTableContract.validate(pricing);
  const pricingTable: PricingTable | null = pricingCheck.ok ? pricingCheck.value : null;
  const { app } = createApp({
    store: new D1StateStore(env.DB),
    demo: await createSelectedDemo(),
    policy: loadPolicy(policy),
    pricing: pricingTable,
    env: {
      basePath: env.BASE_PATH ?? "",
      ...(env.OPERATOR_PASSCODE ? { operatorPasscode: env.OPERATOR_PASSCODE } : {}),
      ...(env.APPROVER_PASSCODE ? { approverPasscode: env.APPROVER_PASSCODE } : {}),
      ...(env.IP_HASH_KEY ? { ipHashKey: env.IP_HASH_KEY } : {}),
      ...(env.ALLOWED_ORIGIN ? { allowedOrigin: env.ALLOWED_ORIGIN } : {}),
    },
    secrets: {
      liveFlag: env.LIVE_ENABLED === "true",
      ...(env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {}),
      ...(env.OPENAI_MODEL ? { openaiModel: env.OPENAI_MODEL } : {}),
      ...(env.ANTHROPIC_API_KEY ? { anthropicApiKey: env.ANTHROPIC_API_KEY } : {}),
      ...(env.ANTHROPIC_MODEL ? { anthropicModel: env.ANTHROPIC_MODEL } : {}),
    },
    transport: (input, init) => fetch(input, init),
    clock: systemClock,
    ids: new RandomIds(),
    logger: consoleLogger((line) => console.log(line)),
  });
  return app;
}

export async function onRequest(context: PagesEventContext<Env>): Promise<Response> {
  const env = context.env;
  const base = env.BASE_PATH ?? "";
  const url = new URL(context.request.url);
  if (!url.pathname.startsWith(`${base}/api/`)) return context.next();
  if (env.DEMO_ID && env.DEMO_ID !== DEMO_ID) {
    return new Response(
      JSON.stringify({ error: { code: "DEMO_MISMATCH", message: "This deployment was built for a different demo.", retryable: false }, requestId: "none" }),
      { status: 503, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }
    );
  }
  cached ??= build(env);
  const app = await cached;
  return app.handle(context.request, context.request.headers.get("CF-Connecting-IP"));
}

export const banner = REPLAY_BANNER;
