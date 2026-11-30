// Local development server: serves dist/ and the API over a node:sqlite D1
// adapter, bound to 127.0.0.1 only. LIVE stays disabled unless LIVE_ENABLED=true
// and provider secrets are present in the local environment; values are never printed.
// Usage: node scripts/build.ts && node node/serve.ts [--port 8788]

import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";
import { createApp } from "../kernel/http.ts";
import { D1StateStore } from "../kernel/store-d1.ts";
import { RandomIds, randomToken, systemClock } from "../kernel/auth.ts";
import { consoleLogger } from "../kernel/tracing.ts";
import { SqliteD1Database } from "./d1-sqlite.ts";
import { ROOT, argValue, isMain, loadDemo, loadPolicyFile, loadPricingFile, selectedDemoFolder } from "./demo-loader.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

async function main(): Promise<void> {
  const port = Number(argValue("--port", "8788"));
  // Serve the demo that dist/ was built for unless --demo names another.
  const folder = argValue("--demo", selectedDemoFolder() ?? "_template");
  const dbPath = join(ROOT, ".wrangler", "local-kernel.sqlite");
  const fresh = !existsSync(dbPath);
  mkdirSync(join(ROOT, ".wrangler"), { recursive: true });
  const d1 = new SqliteD1Database(dbPath);
  if (fresh) d1.db.exec(readFileSync(join(ROOT, "migrations", "0001_initial.sql"), "utf8"));
  const env = process.env;
  const origin = `http://127.0.0.1:${port}`;
  const { app, live } = createApp({
    store: new D1StateStore(d1),
    demo: await loadDemo(folder),
    policy: loadPolicyFile(),
    pricing: loadPricingFile(),
    env: {
      basePath: "",
      ...(env.OPERATOR_PASSCODE ? { operatorPasscode: env.OPERATOR_PASSCODE } : {}),
      ...(env.APPROVER_PASSCODE ? { approverPasscode: env.APPROVER_PASSCODE } : {}),
      ipHashKey: env.IP_HASH_KEY ?? randomToken(24),
      allowedOrigin: origin,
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
    logger: consoleLogger((line) => process.stdout.write(`${line}\n`)),
  });
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname.startsWith("/api/")) {
        const chunks: Uint8Array[] = [];
        for await (const c of req) chunks.push(c);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
        // Local HTTP has no TLS; the Secure cookie flag still applies on 127.0.0.1 in current browsers.
        const body = chunks.length ? new Blob(chunks as BlobPart[]) : undefined;
        const request = new Request(url, { method: req.method ?? "GET", headers, ...(body && req.method !== "GET" ? { body } : {}) });
        const response = await app.handle(request, req.socket.remoteAddress ?? null);
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(new Uint8Array(await response.arrayBuffer()));
        return;
      }
      const file = join(ROOT, "dist", url.pathname === "/" ? "index.html" : url.pathname.slice(1));
      if (!file.startsWith(join(ROOT, "dist")) || !existsSync(file)) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream");
      res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'");
      res.end(readFileSync(file));
    })().catch(() => {
      res.statusCode = 500;
      res.end("Internal error");
    });
  });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`serving ${folder} at ${origin} (LIVE ${live.enabled ? "enabled" : "disabled"})\n`);
  });
}

if (isMain(import.meta.url)) await main();
