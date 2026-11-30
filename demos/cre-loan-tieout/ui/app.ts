// Page script for the CRE loan-file tie-out demonstration. It talks to the
// kernel's same-origin JSON API and renders explicit UI state. Every value from
// the server or from a document is written with textContent; this file never
// parses HTML strings.

import { withLoading } from "../../../ui/loading.ts";

// ---------------------------------------------------------------------------
// Response shapes (the subset this page reads)
// ---------------------------------------------------------------------------

interface ApiErrorBody {
  error?: { code?: string; message?: string; retryable?: boolean; fieldErrors?: Record<string, string> };
}

interface Citation {
  documentId: string;
  locator: string;
  start: number;
  end: number;
  quote: string;
}

interface Amount {
  value: number;
  unit: string;
  display: string;
}

interface TieCheck {
  checkId: string;
  label: string;
  stated: Amount | null;
  statedSource: string;
  recomputed: Amount | null;
  recomputedBasis: string;
  difference: Amount | null;
  tolerance: string;
  status: string;
  note: string | null;
  citations: Citation[];
}

interface Covenant {
  covenantId: string;
  label: string;
  threshold: Amount | null;
  stated: Amount | null;
  statedResult: string;
  defined: Amount | null;
  definedResult: string;
  definitionLocator: string | null;
  citations: Citation[];
}

interface FigureCheck {
  figureId: string;
  label: string;
  value: number | null;
  source: { documentId: string; locator: string; quote: string } | null;
  expectedLocator: string;
  status: string;
  problems: string[];
  citation: Citation | null;
}

interface TieOut {
  checks: TieCheck[];
  covenants: Covenant[];
  figures: FigureCheck[];
}

interface TieException {
  code: string;
  severity: string;
  title: string;
  reason: string;
  citations: Citation[];
}

interface Decision {
  disposition: string;
  proposedAction: string;
  reasonCodes: string[];
  counts: { blocking: number; review: number; informational: number };
  exceptions: TieException[];
  summary: string;
}

interface Intake {
  injection: { findings: { locator: string; rule: string }[] };
  missingDocuments: string[];
}

interface LoanFile {
  loanFileId: string;
  loan: { loanNumber: string; propertyName: string; totalUnits: number; reviewType: string; asOfDate: string };
  text: string;
  faultInjection: { note: string } | null;
}

interface StepRow {
  stepId: string;
  kind: string;
  state: string;
  attemptCount: number;
  lastErrorCode: string | null;
  output: unknown;
}

interface RunView {
  run: {
    id: string;
    mode: string;
    state: string;
    deadLetterCode: string | null;
    deadLetterReason: string | null;
    input: LoanFile;
  };
  banner: string;
  workflow: { id: string; kind: string }[];
  steps: StepRow[];
  approval: { id: string; revision: number; state: string; proposalHash: string; reason: string | null; proposal: { payload?: Record<string, unknown> } | null } | null;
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
  validation: string;
  approvalDecision: string | null;
  attributes: { status?: string; usage?: string; errorCode?: string; fixtureOrigin?: string; tool?: string; disposition?: string };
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

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function badge(kind: string, text: string): HTMLSpanElement {
  const b = make("span", text, "badge");
  b.dataset.kind = kind;
  return b;
}

const RESULT_TEXT: Record<string, string> = {
  TIES: "Ties",
  DIFFERS: "Differs",
  NOT_COMPUTED: "Not computed",
  PASS: "Pass",
  FAIL: "Fail",
  AT_THRESHOLD: "Pass at threshold",
  NOT_STATED: "Not stated",
  VALID: "Supported",
  INVALID: "Not supported",
  NOT_PROVIDED: "Document absent",
  BLOCKING: "Blocking",
  REVIEW: "Review",
  INFORMATIONAL: "Informational",
};

const STEP_TEXT: Record<string, string> = {
  intake: "Intake: validate the loan file against its data contracts",
  extract: "Extraction: structured figures with a source row for each (authored fixture)",
  tieout: "Tie-out: recompute every figure from source rows under the agreement's definitions",
  classify: "Exceptions: classify by severity with plain-language reasons",
  propose: "Proposed action: queue for credit officer approval",
  write: "Write: simulated credit file record (after approval only)",
};

const ACTION_TEXT: Record<string, string> = {
  RELEASE_TO_CREDIT_COMMITTEE: "Release package to credit committee",
  RETURN_TO_ANALYST: "Return to analyst with exceptions",
};

function sourceId(locator: string): string {
  return `src-${locator.replace(/[^A-Za-z0-9-]/g, "_")}`;
}

function citeLink(c: Citation | { locator: string }): HTMLAnchorElement {
  const a = make("a", c.locator, "cite");
  a.href = `#${sourceId(c.locator)}`;
  a.setAttribute("aria-label", `Source row ${c.locator}`);
  a.addEventListener("click", (event) => {
    event.preventDefault();
    showSource(c.locator);
  });
  return a;
}

function citeList(citations: readonly (Citation | { locator: string })[]): HTMLUListElement {
  const ul = make("ul", undefined, "cite-list");
  const seen = new Set<string>();
  for (const c of citations) {
    if (seen.has(c.locator)) continue;
    seen.add(c.locator);
    const li = make("li");
    li.appendChild(citeLink(c));
    ul.appendChild(li);
  }
  return ul;
}

function cell(tr: HTMLTableRowElement, label: string, content: string | Node, className?: string): void {
  const td = make("td", undefined, className);
  td.dataset.label = label;
  if (typeof content === "string") td.textContent = content;
  else td.appendChild(content);
  tr.appendChild(td);
}

function showSource(locator: string): void {
  const target = document.getElementById(sourceId(locator));
  if (!target) {
    setStatus(`Row ${locator} is not in the loan file text.`, "error");
    return;
  }
  for (const h of Array.from(document.querySelectorAll(".source-line.highlight"))) h.classList.remove("highlight");
  target.classList.add("highlight");
  target.scrollIntoView({ block: "center" });
  target.focus();
}

// ---------------------------------------------------------------------------
// State and API
// ---------------------------------------------------------------------------

const basePath = (document.querySelector('meta[name="pow-base-path"]') as HTMLMetaElement | null)?.content ?? "";
const pageNonce = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const state = {
  csrf: "",
  role: "visitor",
  runId: "",
  fileId: "",
  advancing: false,
  keys: new Map<string, string>(),
  renderedSourceFor: "",
};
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

function report(error: unknown): void {
  if (error instanceof ApiFailure) setStatus(`${error.message} (${error.code})`, "error");
  else setStatus("The request could not be completed. Check the connection and try again.", "error");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Session and file list
// ---------------------------------------------------------------------------

function renderRole(role: string): void {
  state.role = role;
  el("role-display").textContent = role;
  el("approver-signin").hidden = role === "approver";
  el("signout-button").hidden = role === "visitor";
}

async function loadSession(): Promise<void> {
  const s = await api<{ role: string; csrfToken: string }>("GET", "/api/session");
  state.csrf = s.csrfToken;
  renderRole(s.role);
}

async function loadDemo(): Promise<void> {
  const d = await api<{ title: string; disclaimer: string; banner: string; examples: { id: string; label: string; tags: string[] }[] }>("GET", "/api/demo");
  el("demo-title").textContent = d.title;
  el("disclaimer").textContent = d.disclaimer;
  const list = el("file-list");
  clear(list);
  d.examples.forEach((ex, i) => {
    const label = make("label", undefined, "file-option");
    label.htmlFor = `file-${ex.id}`;
    const input = make("input");
    input.type = "radio";
    input.name = "loanFile";
    input.id = `file-${ex.id}`;
    input.value = ex.id;
    if (i === 0) input.checked = true;
    const text = make("span");
    text.appendChild(make("span", ex.label));
    text.appendChild(make("span", `Synthetic loan file ${ex.id}`, "file-meta"));
    label.appendChild(input);
    label.appendChild(text);
    list.appendChild(label);
  });
}

function selectedFile(): string {
  const checked = document.querySelector('input[name="loanFile"]:checked') as HTMLInputElement | null;
  return checked?.value ?? "";
}

function keyFor(fileId: string): string {
  let key = state.keys.get(fileId);
  if (!key) {
    key = `${fileId}-${pageNonce}-${state.keys.size + 1}`.replace(/[^A-Za-z0-9_-]/g, "_");
    state.keys.set(fileId, key);
  }
  return key;
}

// ---------------------------------------------------------------------------
// Rendering a run
// ---------------------------------------------------------------------------

function stepOutput<T>(view: RunView, stepId: string): T | null {
  const s = view.steps.find((x) => x.stepId === stepId && x.state === "COMPLETED");
  return s ? (s.output as T) : null;
}

function renderSource(file: LoanFile, flagged: Set<string>): void {
  const key = `${file.loanFileId}:${flagged.size}`;
  if (state.renderedSourceFor === key) return;
  state.renderedSourceFor = key;
  const view = el("source-view");
  clear(view);
  for (const line of file.text.split("\n")) {
    if (line.startsWith("### DOCUMENT ")) {
      view.appendChild(make("p", line.slice(13), "source-doc"));
      continue;
    }
    const m = /^\[([A-Z0-9.-]+)\] /.exec(line);
    const p = make("p", undefined, "source-line");
    if (m && m[1]) {
      p.id = sourceId(m[1]);
      p.tabIndex = -1;
      if (flagged.has(m[1])) {
        p.classList.add("flagged");
        p.appendChild(make("span", "Flagged instruction-like text, ignored: ", "flag-label"));
      }
    }
    p.appendChild(document.createTextNode(line));
    view.appendChild(p);
  }
  el("source-section").hidden = false;
}

function renderSteps(view: RunView, traces: TraceRow[]): void {
  const list = el("step-list");
  clear(list);
  for (const step of view.workflow) {
    const row = view.steps.find((s) => s.stepId === step.id);
    const li = make("li");
    li.dataset.state = row?.state ?? "PENDING";
    li.appendChild(make("p", `${STEP_TEXT[step.id] ?? step.id}`, "step-title"));
    const stepTraces = traces.filter((t) => t.stepId === step.id && t.kind === "step");
    const last = stepTraces[stepTraces.length - 1];
    const failure = [...stepTraces].reverse().find((t) => t.attributes.errorCode && t.attributes.errorCode !== "STEP_FAILED");
    const parts = [
      `State: ${row ? row.state.replace(/_/g, " ").toLowerCase() : "not started"}`,
      row ? `attempts ${row.attemptCount}` : "",
      last ? `latency ${last.latencyMs === null ? "unknown" : `${last.latencyMs} ms`}` : "",
      row?.lastErrorCode ? `last error ${row.lastErrorCode}` : "",
      failure && row?.state !== "COMPLETED" ? `cause ${failure.attributes.errorCode}` : "",
    ].filter(Boolean);
    li.appendChild(make("p", parts.join(", "), "step-detail"));
    if (step.id === "propose" && view.approval) li.appendChild(make("p", `Approval: ${view.approval.state.toLowerCase()}`, "step-detail"));
    list.appendChild(li);
  }
}

function renderDecision(view: RunView, decision: Decision | null): void {
  el("decision-section").hidden = decision === null;
  if (!decision) return;
  el("decision-action").textContent = ACTION_TEXT[decision.proposedAction] ?? decision.proposedAction;
  if (decision.disposition === "HOLD") el("decision-action").textContent = "Hold: return to analyst until the missing document arrives";
  el("decision-summary").textContent = decision.summary;
  const counts = el("decision-counts");
  clear(counts);
  for (const [kind, n] of [
    ["BLOCKING", decision.counts.blocking],
    ["REVIEW", decision.counts.review],
    ["INFORMATIONAL", decision.counts.informational],
  ] as const) {
    const li = make("li");
    li.appendChild(badge(n === 0 ? "NONE" : kind, `${RESULT_TEXT[kind]}: ${n}`));
    counts.appendChild(li);
  }
  const a = view.approval;
  el("approval-panel").hidden = a === null;
  if (a) {
    el("approval-state").textContent =
      a.state === "PENDING" ? "Pending: waiting for a credit officer" : a.state === "APPROVED" ? "Approved" : `Rejected${a.reason ? `: ${a.reason}` : ""}`;
    const payload = a.proposal?.payload ?? {};
    el("approval-record").textContent = `${String(payload.recordType ?? "record")} with status ${String(payload.packageStatus ?? "unknown")} for loan ${String(payload.loanNumber ?? "")}`;
    el("approval-hash").textContent = a.proposalHash;
    el("decision-form").hidden = !(state.role === "approver" && a.state === "PENDING");
    el("approve-button").dataset.approvalId = a.id;
    el("approve-button").dataset.revision = String(a.revision);
    el("approve-button").dataset.hash = a.proposalHash;
  }
}

function renderExceptions(decision: Decision | null): void {
  el("exceptions-section").hidden = decision === null;
  if (!decision) return;
  const list = el("exception-list");
  clear(list);
  const order = ["BLOCKING", "REVIEW", "INFORMATIONAL"];
  const sorted = [...decision.exceptions].sort((x, y) => order.indexOf(x.severity) - order.indexOf(y.severity));
  for (const e of sorted) {
    const li = make("li");
    li.dataset.severity = e.severity;
    const title = make("p", undefined, "exception-title");
    title.appendChild(badge(e.severity, RESULT_TEXT[e.severity] ?? e.severity));
    title.appendChild(document.createTextNode(` ${e.title} (${e.code})`));
    li.appendChild(title);
    li.appendChild(make("p", e.reason));
    if (e.citations.length > 0) li.appendChild(citeList(e.citations));
    list.appendChild(li);
  }
  if (sorted.length === 0) list.appendChild(make("li", "No exceptions. Every figure ties to its source and every covenant passes under the agreement's definitions."));
}

function renderTieOut(tie: TieOut | null): void {
  el("tieout-section").hidden = tie === null;
  if (!tie) return;
  const body = el("tieout-body");
  clear(body);
  for (const c of tie.checks) {
    const tr = make("tr");
    const label = make("span");
    label.appendChild(make("strong", c.label));
    if (c.note) label.appendChild(make("span", ` ${c.note}`));
    cell(tr, "Check", label);
    cell(tr, "Stated", `${c.stated?.display ?? "not stated"} (${c.statedSource})`, "num");
    cell(tr, "Recomputed", `${c.recomputed?.display ?? "not computed"} (${c.recomputedBasis})`, "num");
    cell(tr, "Difference", c.difference?.display ?? "none", "num");
    cell(tr, "Tolerance", c.tolerance);
    cell(tr, "Result", badge(c.status, RESULT_TEXT[c.status] ?? c.status));
    cell(tr, "Source rows", c.citations.length > 0 ? citeList(c.citations) : "none");
    body.appendChild(tr);
  }
  const cov = el("covenant-body");
  clear(cov);
  for (const c of tie.covenants) {
    const tr = make("tr");
    cell(tr, "Covenant", c.label);
    cell(tr, "Minimum", c.threshold?.display ?? "not stated", "num");
    cell(tr, "Stated", c.stated?.display ?? "not stated", "num");
    cell(tr, "Stated result", badge(c.statedResult, RESULT_TEXT[c.statedResult] ?? c.statedResult));
    cell(tr, "Under the agreement", c.defined?.display ?? "not computed", "num");
    cell(tr, "Result under the agreement", badge(c.definedResult, RESULT_TEXT[c.definedResult] ?? c.definedResult));
    cell(tr, "Definition", c.citations.length > 0 ? citeList(c.citations) : "none");
    cov.appendChild(tr);
  }
  const fig = el("figure-body");
  clear(fig);
  for (const f of tie.figures) {
    const tr = make("tr");
    cell(tr, "Figure", `${f.label} (${f.figureId})`);
    cell(tr, "Value", f.value === null ? "none" : String(f.value), "num");
    cell(tr, "Cited row", f.source ? citeList([{ locator: f.source.locator }]) : "none");
    cell(tr, "Quote", f.source ? `"${f.source.quote}"` : "none");
    const status = make("span");
    status.appendChild(badge(f.status, RESULT_TEXT[f.status] ?? f.status));
    if (f.problems.length > 0) status.appendChild(make("span", ` ${f.problems.join(" ")}`));
    cell(tr, "Citation check", status);
    fig.appendChild(tr);
  }
}

function money(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

function renderTraces(view: RunView, traces: TraceRow[]): void {
  el("trace-section").hidden = false;
  const body = el("trace-body");
  clear(body);
  for (const t of traces) {
    const tr = make("tr");
    const provider = t.kind === "provider" ? `${t.provider ?? "unknown"}${t.attributes.fixtureOrigin ? `, ${t.attributes.fixtureOrigin} fixture` : ""}` : t.kind === "tool" ? `tool ${t.attributes.tool ?? ""}` : "not applicable";
    const tokens = t.kind === "provider" ? (t.attributes.usage === "UNKNOWN" ? "unknown" : `${t.inputTokens ?? "unknown"} / ${t.outputTokens ?? "unknown"}`) : "not applicable";
    const cost =
      t.kind === "provider"
        ? t.estimatedCostMicros === null
          ? "unknown"
          : `${money(t.estimatedCostMicros)}${view.run.mode === "REPLAY" ? " (REPLAY: no model API call)" : ""}`
        : "not applicable";
    const status = `${t.attributes.status ?? "unknown"}${t.attributes.errorCode ? ` (${t.attributes.errorCode})` : ""}${t.approvalDecision ? `, ${t.approvalDecision}` : ""}`;
    cell(tr, "Kind", t.kind);
    cell(tr, "Step", t.stepId);
    cell(tr, "Attempt", String(t.attempt), "num");
    cell(tr, "Status", status);
    cell(tr, "Latency ms", t.latencyMs === null ? "unknown" : String(t.latencyMs), "num");
    cell(tr, "Provider and fixture", provider);
    cell(tr, "Tokens in and out", tokens, "num");
    cell(tr, "Model cost", cost, "num");
    cell(tr, "Validation", t.validation);
    body.appendChild(tr);
  }
  const provider = traces.find((t) => t.kind === "provider" && t.attributes.fixtureOrigin);
  if (provider?.attributes.fixtureOrigin === "authored") el("run-origin").textContent = "Authored fixture (written by the demo author; not model output)";
  else if (provider?.attributes.fixtureOrigin === "recorded") el("run-origin").textContent = "Recorded fixture (a reviewed recording, replayed)";
}

function renderRun(view: RunView, traces: TraceRow[]): void {
  const file = view.run.input;
  el("progress-section").hidden = false;
  el("mode-banner").textContent = view.banner;
  el("run-file").textContent = `${file.loanFileId}, loan ${file.loan.loanNumber}, ${file.loan.propertyName}, ${file.loan.totalUnits} units, as of ${file.loan.asOfDate}`;
  el("run-id").textContent = view.run.id;
  el("run-mode").textContent = view.run.mode;
  el("run-state").textContent = view.run.state.replace(/_/g, " ").toLowerCase();
  const dead = view.run.state === "DEAD_LETTER";
  el("dead-letter").hidden = !dead;
  if (dead) {
    const fault = file.faultInjection ? ` ${file.faultInjection.note}` : "";
    el("dead-letter-text").textContent = `The run stopped at a checkpoint (${view.run.deadLetterCode ?? "unknown"}). ${view.run.deadLetterReason ?? ""}${fault}${view.run.deadLetterCode === "STEP_FAILED" ? " Completed steps are kept and are not repeated on resume." : " This run cannot be resumed; nothing was proposed or written."}`;
  }
  el("resume-button").hidden = !(dead && view.run.deadLetterCode === "STEP_FAILED");
  el("advance-button").hidden = !(view.run.state === "RUNNING" || view.run.state === "CREATED") || state.advancing;
  renderSteps(view, traces);
  const intake = stepOutput<Intake>(view, "intake");
  renderSource(file, new Set((intake?.injection.findings ?? []).map((f) => f.locator)));
  const decision = stepOutput<Decision>(view, "classify");
  renderDecision(view, decision);
  renderExceptions(decision);
  renderTieOut(stepOutput<TieOut>(view, "tieout"));
  renderTraces(view, traces);
}

async function refresh(): Promise<RunView | null> {
  if (!state.runId) return null;
  const view = await api<RunView>("GET", `/api/runs/${state.runId}`);
  const traces = await api<{ traces: TraceRow[] }>("GET", `/api/runs/${state.runId}/traces`);
  renderRun(view, traces.traces);
  if (view.approval?.state === "APPROVED" && view.run.state === "SUCCEEDED") {
    const down = await api<{ record: { id: string; payload: Record<string, unknown>; createdAt: number } | null }>("GET", `/api/runs/${state.runId}/downstream`);
    renderDownstream(down.record);
  } else {
    el("downstream-section").hidden = true;
  }
  return view;
}

function renderDownstream(record: { id: string; payload: Record<string, unknown>; createdAt: number } | null): void {
  el("downstream-section").hidden = record === null;
  if (!record) return;
  const facts = el("downstream-facts");
  clear(facts);
  for (const [k, v] of [
    ["Record ID", record.id],
    ["Status", String(record.payload.packageStatus ?? "")],
    ["Action", ACTION_TEXT[String(record.payload.action ?? "")] ?? String(record.payload.action ?? "")],
    ["Written at", new Date(record.createdAt).toISOString()],
  ] as const) {
    facts.appendChild(make("dt", k));
    facts.appendChild(make("dd", v));
  }
  el("downstream-record").textContent = JSON.stringify(record.payload, null, 2);
}

async function advanceLoop(): Promise<void> {
  if (state.advancing || !state.runId) return;
  state.advancing = true;
  try {
    for (let i = 0; i < 40; i += 1) {
      const r = await api<{ state: string; retryAfterMs: number | null }>("POST", `/api/runs/${state.runId}/advance`);
      await refresh();
      if (r.state !== "RUNNING" && r.state !== "CREATED") {
        if (r.state === "WAITING_APPROVAL") setStatus("Tie-out complete. The proposed action is waiting for a credit officer's approval.", "ok");
        else if (r.state === "DEAD_LETTER") setStatus("The run stopped at a checkpoint. See the workflow progress for the reason.", "error");
        else if (r.state === "SUCCEEDED") setStatus("The approved record was written to the simulated credit file. The run is complete.", "ok");
        else if (r.state === "REJECTED") setStatus("The proposal was rejected. Nothing was written.", "ok");
        else setStatus(`Run state: ${r.state.toLowerCase()}.`, "ok");
        return;
      }
      if (r.retryAfterMs && r.retryAfterMs > 0) {
        setStatus(`A step will retry in ${Math.ceil(r.retryAfterMs / 1000)} second(s).`);
        await wait(Math.min(r.retryAfterMs, 60_000));
      } else {
        await wait(250);
      }
    }
  } catch (error) {
    report(error);
  } finally {
    state.advancing = false;
    if (state.runId) await refresh().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function createRun(fileId: string, key: string): Promise<{ id: string; created: boolean }> {
  const created = await api<{ run: { id: string }; created: boolean }>("POST", "/api/runs", { mode: "REPLAY", exampleId: fileId }, { "idempotency-key": key });
  return { id: created.run.id, created: created.created };
}

function showRepeatButtons(fileId: string): void {
  el("again-button").hidden = !fileId;
  el("fresh-button").hidden = !fileId;
}

async function onStart(event: Event): Promise<void> {
  event.preventDefault();
  const fileId = selectedFile();
  el("file-error").textContent = fileId ? "" : "Choose a synthetic loan file.";
  if (!fileId) return;
  try {
    const { id, created } = await createRun(fileId, keyFor(fileId));
    state.runId = id;
    state.fileId = fileId;
    state.renderedSourceFor = "";
    showRepeatButtons(fileId);
    const note = el("idempotency-note");
    note.hidden = created;
    note.textContent = created ? "" : `This file was already submitted from this page with the same idempotency key, so the existing run ${id} is shown and nothing is created or written twice.`;
    setStatus(created ? "Run created. Advancing one step at a time." : "Existing run returned for the same idempotency key.");
    await refresh();
    await advanceLoop();
  } catch (error) {
    if (error instanceof ApiFailure && error.fieldErrors["/exampleId"]) el("file-error").textContent = error.fieldErrors["/exampleId"];
    report(error);
  }
}

async function onAgain(): Promise<void> {
  if (!state.fileId) return;
  try {
    const { id, created } = await createRun(state.fileId, keyFor(state.fileId));
    const note = el("idempotency-note");
    note.hidden = false;
    note.textContent = created
      ? `A new run ${id} was created.`
      : `Second submission with the same idempotency key returned the same run (${id}); the server created no new run and the credit file record can be written at most once.`;
    setStatus(created ? "New run created." : "Duplicate submission recognized. Same run returned.", "ok");
    state.runId = id;
    await refresh();
  } catch (error) {
    report(error);
  }
}

async function onFresh(): Promise<void> {
  if (!state.fileId) return;
  state.keys.delete(state.fileId);
  state.keys.set(state.fileId, `${state.fileId}-${pageNonce}-fresh-${Date.now()}`.replace(/[^A-Za-z0-9_-]/g, "_"));
  const fake = new Event("submit");
  const checked = document.getElementById(`file-${state.fileId}`) as HTMLInputElement | null;
  if (checked) checked.checked = true;
  await onStart(fake);
}

async function onSignIn(event: Event): Promise<void> {
  event.preventDefault();
  const passcode = el<HTMLInputElement>("passcode-input").value;
  fieldError("passcode-input", "passcode-error", passcode ? "" : "Enter the approver passcode.");
  if (!passcode) return;
  try {
    const s = await api<{ role: string; csrfToken: string }>("POST", "/api/session/login", { role: "approver", passcode });
    state.csrf = s.csrfToken;
    el<HTMLInputElement>("passcode-input").value = "";
    fieldError("passcode-input", "passcode-error", "");
    renderRole(s.role);
    setStatus("Signed in as approver. Review the exceptions, then approve or reject.", "ok");
    await refresh();
  } catch (error) {
    if (error instanceof ApiFailure && error.fieldErrors["/passcode"]) fieldError("passcode-input", "passcode-error", error.fieldErrors["/passcode"]);
    else if (error instanceof ApiFailure) fieldError("passcode-input", "passcode-error", error.message);
    report(error);
  }
}

async function onSignOut(): Promise<void> {
  try {
    await api("POST", "/api/session/logout");
    await loadSession();
    state.runId = "";
    state.keys.clear();
    for (const id of ["progress-section", "decision-section", "exceptions-section", "tieout-section", "source-section", "trace-section", "downstream-section"]) el(id).hidden = true;
    setStatus("Signed out. Runs from the approver session are no longer shown.", "ok");
  } catch (error) {
    report(error);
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
    setStatus(decision === "APPROVE" ? "Approved. Writing the simulated credit file record." : "Rejected. Nothing will be written.", "ok");
    el<HTMLTextAreaElement>("reason-input").value = "";
    await refresh();
    if (decision === "APPROVE") await advanceLoop();
  } catch (error) {
    report(error);
  }
}

async function onResume(): Promise<void> {
  try {
    await api("POST", `/api/runs/${state.runId}/resume`);
    setStatus("Resumed from the last checkpoint.");
    await advanceLoop();
  } catch (error) {
    report(error);
  }
}

async function main(): Promise<void> {
  el("start-form").addEventListener("submit", (e) => void onStart(e));
  el("again-button").addEventListener("click", () => void onAgain());
  el("fresh-button").addEventListener("click", () => void onFresh());
  el("signin-form").addEventListener("submit", (e) => void onSignIn(e));
  el("signout-button").addEventListener("click", () => void onSignOut());
  el("approve-button").addEventListener("click", () => void onDecision("APPROVE"));
  el("reject-button").addEventListener("click", () => void onDecision("REJECT"));
  el("advance-button").addEventListener("click", () => void advanceLoop());
  el("resume-button").addEventListener("click", () => void onResume());
  try {
    await loadSession();
    await loadDemo();
    setStatus("Ready. Choose a synthetic loan file and run the tie-out. No passcode is needed to see results.");
  } catch (error) {
    report(error);
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void main());
else void main();
