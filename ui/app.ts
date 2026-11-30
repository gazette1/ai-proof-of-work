// API client and explicit UI state rendering. Every value from the server or
// from a document is written with textContent; this file never parses HTML strings.

import { withLoading } from "./loading.ts";

interface ApiErrorBody {
  error?: { code?: string; message?: string; retryable?: boolean; fieldErrors?: Record<string, string> };
}

interface RunView {
  run: {
    id: string;
    mode: string;
    state: string;
    deadLetterCode: string | null;
    deadLetterReason: string | null;
    input: { text?: string; documentId?: string } | null;
    output: { disposition?: string; reasonCodes?: string[]; evidence?: { field: string; start: number; end: number; quote: string }[] } | null;
  };
  banner: string;
  workflow: { id: string; kind: string }[];
  steps: { stepId: string; kind: string; state: string; attemptCount: number; lastErrorCode: string | null }[];
  approval: { id: string; revision: number; state: string; proposalHash: string; proposal: { payload?: unknown } | null } | null;
  viewerRole: string;
}

interface TraceRow {
  kind: string;
  stepId: string;
  attempt: number;
  latencyMs: number | null;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostMicros: number | null;
  reservedCostMicros: number;
  validation: string;
  approvalDecision: string | null;
  attributes: { status?: string; usage?: string };
}

class ApiFailure extends Error {
  readonly code: string;
  readonly status: number;
  readonly fieldErrors: Record<string, string>;
  constructor(status: number, body: ApiErrorBody) {
    super(body.error?.message ?? "The request failed.");
    this.code = body.error?.code ?? "UNKNOWN";
    this.status = status;
    this.fieldErrors = body.error?.fieldErrors ?? {};
  }
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const basePath = (document.querySelector('meta[name="pow-base-path"]') as HTMLMetaElement | null)?.content ?? "";
const state = { csrf: "", role: "visitor", runId: "", advancing: false };
const scheduler = { setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms), clearTimeout: (h: unknown) => window.clearTimeout(h as number) };

function setStatus(text: string, kind: "info" | "error" | "ok" = "info"): void {
  const s = el<HTMLParagraphElement>("status");
  s.textContent = text;
  s.className = kind === "error" ? "status state-error" : kind === "ok" ? "status state-ok" : "status";
}

function setBusy(busy: boolean): void {
  el("main").setAttribute("aria-busy", busy ? "true" : "false");
  for (const b of Array.from(document.querySelectorAll("button"))) {
    if (busy) b.setAttribute("data-was-disabled", b.disabled ? "1" : "0");
    b.disabled = busy ? true : b.getAttribute("data-was-disabled") === "1";
  }
}

async function api<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<T> {
  return withLoading(
    async () => {
      const headers: Record<string, string> = { ...extraHeaders };
      if (method !== "GET") headers["x-csrf-token"] = state.csrf;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`${basePath}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
      });
      const data = (await res.json().catch(() => ({}))) as T & ApiErrorBody;
      if (!res.ok) throw new ApiFailure(res.status, data);
      return data;
    },
    () => {
      setBusy(true);
      setStatus("Working. Waiting for the server.");
    },
    () => setBusy(false),
    scheduler
  );
}

function fieldError(inputId: string, errorId: string, message: string): void {
  const input = el(inputId);
  el(errorId).textContent = message;
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function text(value: unknown): string {
  return value === null || value === undefined ? "unknown" : String(value);
}

function renderRole(role: string): void {
  state.role = role;
  el("role-display").textContent = role;
  el("queue-section").hidden = role !== "approver";
}

async function loadSession(): Promise<void> {
  const s = await api<{ role: string; csrfToken: string }>("GET", "/api/session");
  state.csrf = s.csrfToken;
  renderRole(s.role);
}

async function loadDemo(): Promise<void> {
  const d = await api<{ title: string; disclaimer: string; banner: string; examples: { id: string; label: string }[] }>("GET", "/api/demo");
  el("demo-title").textContent = d.title;
  el("disclaimer").textContent = d.disclaimer;
  el("mode-banner").textContent = d.banner;
  const select = el<HTMLSelectElement>("example-select");
  clear(select);
  for (const ex of d.examples) {
    const option = document.createElement("option");
    option.value = ex.id;
    option.textContent = `${ex.label} (${ex.id})`;
    select.appendChild(option);
  }
}

function renderRun(view: RunView): void {
  el("run-section").hidden = false;
  el("mode-banner").textContent = view.banner;
  el("run-id").textContent = view.run.id;
  el("run-mode").textContent = view.run.mode;
  el("run-state").textContent = view.run.state;
  el("run-decision").textContent = view.run.output?.disposition ?? "not decided yet";
  el("run-reasons").textContent = view.run.output?.reasonCodes?.join(", ") ?? "none yet";
  const dead = el("dead-letter");
  dead.hidden = view.run.state !== "DEAD_LETTER";
  dead.textContent = view.run.state === "DEAD_LETTER" ? `Stopped (${text(view.run.deadLetterCode)}). ${text(view.run.deadLetterReason)}` : "";
  el("resume-button").hidden = view.run.state !== "DEAD_LETTER";
  el("advance-button").hidden = !(view.run.state === "RUNNING" || view.run.state === "CREATED");
  const list = el("step-list");
  clear(list);
  for (const step of view.workflow) {
    const row = view.steps.find((s) => s.stepId === step.id);
    const li = document.createElement("li");
    li.textContent = `${step.id} (${step.kind}): ${row ? `${row.state}, attempts ${row.attemptCount}` : "not started"}${row?.lastErrorCode ? `, last error ${row.lastErrorCode}` : ""}`;
    list.appendChild(li);
  }
  el("document-text").textContent = view.run.input?.text ?? "";
  const ev = el("evidence-list");
  clear(ev);
  for (const e of view.run.output?.evidence ?? []) {
    const li = document.createElement("li");
    li.textContent = `${e.field}: "${e.quote}" at characters ${e.start} to ${e.end}`;
    ev.appendChild(li);
  }
  if (ev.childElementCount === 0) {
    const li = document.createElement("li");
    li.textContent = "No evidence recorded.";
    ev.appendChild(li);
  }
  const a = view.approval;
  el("approval-section").hidden = a === null;
  if (a) {
    el("approval-state").textContent = a.state;
    el("approval-hash").textContent = a.proposalHash;
    el("approval-payload").textContent = JSON.stringify(a.proposal?.payload ?? null, null, 2);
    el("decision-form").hidden = !(state.role === "approver" && a.state === "PENDING");
    el("approve-button").dataset.approvalId = a.id;
    el("approve-button").dataset.revision = String(a.revision);
    el("approve-button").dataset.hash = a.proposalHash;
  }
}

function renderTraces(traces: TraceRow[]): void {
  el("trace-section").hidden = false;
  const body = el("trace-body");
  clear(body);
  for (const t of traces) {
    const tr = document.createElement("tr");
    const usageUnknown = t.attributes.usage === "UNKNOWN";
    const cells = [
      t.kind,
      t.stepId,
      String(t.attempt),
      text(t.attributes.status),
      t.latencyMs === null ? "unknown" : String(t.latencyMs),
      t.provider ? `${t.provider} / ${text(t.model)}` : "not applicable",
      t.kind === "provider" ? (usageUnknown ? "unknown" : `${text(t.inputTokens)} / ${text(t.outputTokens)}`) : "not applicable",
      t.kind === "provider" ? (t.estimatedCostMicros === null ? "unknown" : String(t.estimatedCostMicros)) : "not applicable",
      String(t.reservedCostMicros),
      t.validation,
      t.approvalDecision ?? "none",
    ];
    for (const c of cells) {
      const td = document.createElement("td");
      td.textContent = c;
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
}

async function refresh(): Promise<RunView | null> {
  if (!state.runId) return null;
  const view = await api<RunView>("GET", `/api/runs/${state.runId}`);
  renderRun(view);
  const traces = await api<{ traces: TraceRow[] }>("GET", `/api/runs/${state.runId}/traces`);
  renderTraces(traces.traces);
  const down = await api<{ record: unknown }>("GET", `/api/runs/${state.runId}/downstream`);
  el("downstream-section").hidden = down.record === null;
  el("downstream-record").textContent = down.record === null ? "" : JSON.stringify(down.record, null, 2);
  return view;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function advanceLoop(): Promise<void> {
  if (state.advancing || !state.runId) return;
  state.advancing = true;
  try {
    for (let i = 0; i < 40; i += 1) {
      const r = await api<{ state: string; retryAfterMs: number | null }>("POST", `/api/runs/${state.runId}/advance`);
      await refresh();
      if (r.state !== "RUNNING" && r.state !== "CREATED") {
        setStatus(`Run is ${r.state}.`, r.state === "DEAD_LETTER" ? "error" : "ok");
        return;
      }
      if (r.retryAfterMs && r.retryAfterMs > 0) {
        setStatus(`Waiting ${Math.ceil(r.retryAfterMs / 1000)} seconds before the next attempt.`);
        await wait(Math.min(r.retryAfterMs, 60_000));
      }
    }
  } catch (error) {
    report(error);
  } finally {
    state.advancing = false;
  }
}

function report(error: unknown): void {
  if (error instanceof ApiFailure) setStatus(`${error.message} (${error.code})`, "error");
  else setStatus("The request could not be completed. Check the connection and try again.", "error");
}

async function onStart(event: Event): Promise<void> {
  event.preventDefault();
  const exampleId = el<HTMLSelectElement>("example-select").value;
  fieldError("example-select", "example-error", exampleId ? "" : "Choose a synthetic example.");
  if (!exampleId) return;
  try {
    const created = await api<{ run: { id: string } }>("POST", "/api/runs", { mode: "REPLAY", exampleId }, { "idempotency-key": crypto.randomUUID() });
    state.runId = created.run.id;
    setStatus("Run created. Advancing.");
    await refresh();
    await advanceLoop();
  } catch (error) {
    if (error instanceof ApiFailure && error.fieldErrors["/exampleId"]) fieldError("example-select", "example-error", error.fieldErrors["/exampleId"]);
    report(error);
  }
}

async function onSignIn(event: Event): Promise<void> {
  event.preventDefault();
  const role = el<HTMLSelectElement>("role-select").value;
  const passcode = el<HTMLInputElement>("passcode-input").value;
  fieldError("passcode-input", "passcode-error", passcode ? "" : "Enter the passcode.");
  if (!passcode) return;
  try {
    const s = await api<{ role: string; csrfToken: string }>("POST", "/api/session/login", { role, passcode });
    state.csrf = s.csrfToken;
    el<HTMLInputElement>("passcode-input").value = "";
    fieldError("passcode-input", "passcode-error", "");
    renderRole(s.role);
    setStatus(`Signed in as ${s.role}.`, "ok");
    if (s.role === "approver") await loadQueue();
  } catch (error) {
    if (error instanceof ApiFailure && error.fieldErrors["/passcode"]) fieldError("passcode-input", "passcode-error", error.fieldErrors["/passcode"]);
    report(error);
  }
}

async function onSignOut(): Promise<void> {
  try {
    await api("POST", "/api/session/logout");
    await loadSession();
    setStatus("Signed out.", "ok");
  } catch (error) {
    report(error);
  }
}

async function loadQueue(): Promise<void> {
  const q = await api<{ approvals: { id: string; runId: string; proposalHash: string }[] }>("GET", "/api/approvals");
  const list = el("queue-list");
  clear(list);
  for (const a of q.approvals) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = `Review run ${a.runId}`;
    button.addEventListener("click", () => {
      state.runId = a.runId;
      void refresh().catch(report);
    });
    li.appendChild(button);
    list.appendChild(li);
  }
  if (q.approvals.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No pending proposals.";
    list.appendChild(li);
  }
}

async function onDecision(decision: "APPROVE" | "REJECT"): Promise<void> {
  const b = el("approve-button");
  const reason = el<HTMLTextAreaElement>("reason-input").value.trim();
  fieldError("reason-input", "reason-error", decision === "REJECT" && !reason ? "Give a reason for the rejection." : "");
  if (decision === "REJECT" && !reason) return;
  try {
    await api("POST", `/api/approvals/${b.dataset.approvalId ?? ""}/decision`, {
      decision,
      expectedRevision: Number(b.dataset.revision),
      proposalHash: b.dataset.hash ?? "",
      reason,
    });
    setStatus(decision === "APPROVE" ? "Approved. Writing the simulated record." : "Rejected. Nothing will be written.", "ok");
    await refresh();
    if (decision === "APPROVE") await advanceLoop();
    if (state.role === "approver") await loadQueue();
  } catch (error) {
    report(error);
  }
}

async function onResume(): Promise<void> {
  try {
    await api("POST", `/api/runs/${state.runId}/resume`);
    await advanceLoop();
  } catch (error) {
    report(error);
  }
}

async function main(): Promise<void> {
  el("start-form").addEventListener("submit", (e) => void onStart(e));
  el("signin-form").addEventListener("submit", (e) => void onSignIn(e));
  el("signout-button").addEventListener("click", () => void onSignOut());
  el("approve-button").addEventListener("click", () => void onDecision("APPROVE"));
  el("reject-button").addEventListener("click", () => void onDecision("REJECT"));
  el("advance-button").addEventListener("click", () => void advanceLoop());
  el("resume-button").addEventListener("click", () => void onResume());
  try {
    await loadSession();
    await loadDemo();
    setStatus("Ready. Choose a synthetic example to start a REPLAY run.");
  } catch (error) {
    report(error);
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void main());
else void main();
