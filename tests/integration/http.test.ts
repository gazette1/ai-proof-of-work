// HTTP boundary tests: sessions, CSRF, origin checks, passcodes, rotation,
// authorization (22), approval flow over HTTP, public limits (38), and the
// full template run through the API on the node:sqlite D1 adapter.

import { test } from "node:test";
import assert from "node:assert/strict";
import { STORE_KINDS, firstExample, templateDemo } from "../support/harness.ts";
import { Client, countRuns, errorCode, makeTestApp } from "../support/http.ts";

for (const kind of STORE_KINDS) {
  test(`HTTP. [${kind}] session cookie flags, CSRF and origin checks on mutations`, async () => {
    const t = await makeTestApp({ store: kind });
    const c = new Client(t);
    const s = await c.start();
    assert.equal(s.status, 200);
    assert.equal(s.body.role, "visitor");
    const cookie = s.headers.get("set-cookie") ?? "";
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=14400"]) assert.ok(cookie.includes(flag), flag);
    assert.equal(s.headers.get("cache-control"), "no-store");
    assert.match(s.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    // The CSRF token is not in any URL and is required for mutations.
    const demo = await templateDemo();
    const exampleId = firstExample(demo, "normal");
    const noCsrf = await c.req("POST", "/api/runs", { mode: "REPLAY", exampleId }, { "idempotency-key": "k-no-csrf-01", "x-csrf-token": "" });
    assert.equal(noCsrf.status, 403);
    assert.equal(errorCode(noCsrf), "CSRF_INVALID");
    const wrongOrigin = await c.req("POST", "/api/runs", { mode: "REPLAY", exampleId }, { "idempotency-key": "k-origin-01", origin: "https://evil.test" });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(errorCode(wrongOrigin), "ORIGIN_MISMATCH");
    const noKey = await c.req("POST", "/api/runs", { mode: "REPLAY", exampleId });
    assert.equal(noKey.status, 400);
    const malformed = await c.req("POST", "/api/runs", "{bad", { "idempotency-key": "k-malformed-1" });
    assert.equal(malformed.status, 400);
    const unknownExample = await c.req("POST", "/api/runs", { mode: "REPLAY", exampleId: "doc_nope" }, { "idempotency-key": "k-unknown-01" });
    assert.equal(unknownExample.status, 422);
    assert.ok((unknownExample.body.error as { fieldErrors?: Record<string, string> }).fieldErrors?.["/exampleId"]);
    const ok = await c.createReplay(exampleId, "k-created-001");
    assert.equal(ok.status, 201);
    const repeat = await c.createReplay(exampleId, "k-created-001");
    assert.equal(repeat.status, 200);
    assert.equal((repeat.body.run as { id: string }).id, (ok.body.run as { id: string }).id);
    const conflict = await c.createReplay(firstExample(demo, "mismatch"), "k-created-001");
    assert.equal(conflict.status, 409);
  });

  test(`HTTP. [${kind}] passcode login rotates the session; wrong passcodes fail with a field error`, async () => {
    const t = await makeTestApp({ store: kind });
    const c = new Client(t);
    await c.start();
    const anonymousCookie = c.cookie;
    const bad = await c.login("approver", "not-the-passcode-000");
    assert.equal(bad.status, 401);
    assert.equal(errorCode(bad), "INVALID_CREDENTIALS");
    assert.ok((bad.body.error as { fieldErrors?: Record<string, string> }).fieldErrors?.["/passcode"]);
    assert.ok(!bad.text.includes(t.passcodes.approver));
    const good = await c.login("approver");
    assert.equal(good.status, 200);
    assert.equal(good.body.role, "approver");
    assert.notEqual(c.cookie, anonymousCookie);
    // The old anonymous session was revoked.
    const stale = new Client(t);
    stale.cookie = anonymousCookie;
    const r = await stale.req("GET", "/api/demo");
    assert.equal(r.status, 401);
    const out = await c.req("POST", "/api/session/logout");
    assert.equal(out.status, 200);
    assert.equal((await c.req("GET", "/api/demo")).status, 401);
  });

  test(`22. [${kind}] authorization over HTTP: visitor and operator cannot approve; strangers cannot read runs`, async () => {
    const t = await makeTestApp({ store: kind });
    const demo = await templateDemo();
    const owner = new Client(t, { ip: "203.0.113.1" });
    await owner.start();
    const created = await owner.createReplay(firstExample(demo, "normal"));
    const runId = (created.body.run as { id: string }).id;
    const waiting = await owner.advanceUntilIdle(runId);
    assert.equal(waiting.body.state, "WAITING_APPROVAL");
    const view = await owner.req("GET", `/api/runs/${runId}`);
    const approval = view.body.approval as { id: string; revision: number; proposalHash: string };
    const decision = { decision: "APPROVE", expectedRevision: approval.revision, proposalHash: approval.proposalHash, reason: "ok" };

    const visitorTry = await owner.req("POST", `/api/approvals/${approval.id}/decision`, decision);
    assert.equal(visitorTry.status, 403);
    const operator = new Client(t, { ip: "203.0.113.2" });
    await operator.start();
    await operator.login("operator");
    assert.equal((await operator.req("POST", `/api/approvals/${approval.id}/decision`, decision)).status, 403);
    assert.equal((await operator.req("GET", "/api/approvals")).status, 403);

    const stranger = new Client(t, { ip: "203.0.113.3" });
    await stranger.start();
    for (const path of [`/api/runs/${runId}`, `/api/runs/${runId}/traces`, `/api/runs/${runId}/downstream`]) {
      const r = await stranger.req("GET", path);
      assert.equal(r.status, 404, path);
    }
    assert.equal((await stranger.req("POST", `/api/runs/${runId}/advance`)).status, 404);
    assert.equal((await stranger.req("GET", "/api/runs/run_doesnotexist")).status, 404);

    const approver = new Client(t, { ip: "203.0.113.4" });
    await approver.start();
    await approver.login("approver");
    const list = await approver.req("GET", "/api/approvals");
    assert.equal(list.status, 200);
    assert.equal((list.body.approvals as unknown[]).length, 1);
    assert.equal((await approver.req("GET", `/api/runs/${runId}`)).status, 200);
    const decided = await approver.req("POST", `/api/approvals/${approval.id}/decision`, decision);
    assert.equal(decided.status, 200);
    const replay = await approver.req("POST", `/api/approvals/${approval.id}/decision`, decision);
    assert.equal(replay.status, 409);

    const done = await owner.advanceUntilIdle(runId);
    assert.equal(done.body.state, "SUCCEEDED");
    const downstream = await owner.req("GET", `/api/runs/${runId}/downstream`);
    assert.equal(downstream.status, 200);
    const record = downstream.body.record as { synthetic: boolean; target: string };
    assert.equal(record.synthetic, true);
    assert.equal(record.target, "demo-system");
    const traces = await owner.req("GET", `/api/runs/${runId}/traces`);
    const list2 = traces.body.traces as { kind: string; latencyMs: number | null; estimatedCostMicros: number | null }[];
    assert.ok(list2.some((x) => x.kind === "approval"));
    assert.ok(list2.filter((x) => x.kind === "provider").every((x) => x.estimatedCostMicros === 0));
    const demoInfo = await owner.req("GET", "/api/demo");
    assert.match(String(demoInfo.body.banner), /^REPLAY: recorded or authored fixture; no model API calls$/);
    assert.equal(demoInfo.body.liveAvailable, false);
  });

  test(`38. [${kind}] public limits: exhausted creation and rate limits reject without creating runs`, async () => {
    const t = await makeTestApp({
      store: kind,
      policy: (p) => {
        p.rateLimits.replayCreatesPerDay.limit = 3;
        p.maxActiveRuns = 50;
      },
    });
    const demo = await templateDemo();
    const exampleId = firstExample(demo, "invalid-evidence");
    const a = new Client(t, { ip: "198.51.100.1" });
    await a.start();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await a.createReplay(exampleId)).status);
    assert.deepEqual(statuses, [201, 201, 201, 429]);
    assert.equal(countRuns(t), 3);
    const b = new Client(t, { ip: "198.51.100.2" });
    await b.start();
    const blocked = await b.createReplay(exampleId);
    assert.equal(countRuns(t), 3);
    assert.equal(blocked.status, 429);
    assert.equal(errorCode(blocked), "RATE_LIMITED");
    assert.equal(blocked.headers.get("retry-after"), "60");

    // Per-session creation limit (10 per minute) on a fresh deployment-wide budget.
    const t2 = await makeTestApp({ store: kind, policy: (p) => (p.maxActiveRuns = 50) });
    const c = new Client(t2, { ip: "198.51.100.3" });
    await c.start();
    const codes: number[] = [];
    for (let i = 0; i < 11; i += 1) codes.push((await c.createReplay(exampleId)).status);
    assert.equal(codes.filter((x) => x === 201).length, 10);
    assert.equal(codes[10], 429);
    assert.equal(countRuns(t2), 10);

    // Active-run limit per session, pinned to 3 here (config/policy.json sets 16 so a visitor can open every demo file).
    const t3 = await makeTestApp({ store: kind, policy: (p) => (p.maxActiveRuns = 3) });
    const d = new Client(t3, { ip: "198.51.100.4" });
    await d.start();
    const normal = firstExample(demo, "normal");
    const active: number[] = [];
    for (let i = 0; i < 4; i += 1) active.push((await d.createReplay(normal)).status);
    assert.deepEqual(active, [201, 201, 201, 429]);
    assert.equal(countRuns(t3), 3);

    // Login attempts: 5 per 15 minutes per hashed address, then refused even with the right passcode.
    const t4 = await makeTestApp({ store: kind });
    const e = new Client(t4, { ip: "198.51.100.5" });
    await e.start();
    for (let i = 0; i < 5; i += 1) assert.equal((await e.login("operator", `wrong-passcode-${i}-xxxxxx`)).status, 401);
    const locked = await e.login("operator");
    assert.equal(locked.status, 429);

    // Advance/read limit per session (120 per minute in config; pinned to 5 here).
    const t5 = await makeTestApp({ store: kind, policy: (p) => (p.rateLimits.advanceRead.limit = 5) });
    const f = new Client(t5, { ip: "198.51.100.6" });
    await f.start();
    const reads: number[] = [];
    for (let i = 0; i < 6; i += 1) reads.push((await f.req("GET", "/api/demo")).status);
    assert.deepEqual(reads, [200, 200, 200, 200, 200, 429]);
  });

  test(`HTTP. [${kind}] BASE_PATH scopes every API route and the cookie path`, async () => {
    const t = await makeTestApp({ store: kind, basePath: "/demos/template" });
    const c = new Client(t, { base: "/demos/template" });
    const s = await c.start();
    assert.equal(s.status, 200);
    assert.match(s.headers.get("set-cookie") ?? "", /Path=\/demos\/template;/);
    const root = await t.app.handle(new Request("https://demo.test/api/session"), "203.0.113.9");
    assert.equal(root.status, 404);
  });
}

test("HTTP. a missing IP hash key fails closed with 503", async () => {
  const t = await makeTestApp();
  const { createApp } = await import("../../kernel/http.ts");
  const built = createApp({
    store: t.store,
    demo: await templateDemo(),
    policy: (await import("../support/harness.ts")).policy(),
    pricing: null,
    env: { basePath: "" },
    secrets: { liveFlag: false },
    transport: fetch,
    clock: t.clock,
    ids: { next: (p: string) => `${p}_x${Math.random().toString(36).slice(2)}` },
    logger: () => {},
  });
  const res = await built.app.handle(new Request("https://demo.test/api/session"), "203.0.113.9");
  assert.equal(res.status, 503);
});
