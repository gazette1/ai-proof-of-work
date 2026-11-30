// Validation primitives, the kernel error type, canonical JSON and hashing.
// Contracts are hand-written TypeScript interfaces paired with hand-written
// runtime validators built from the small combinators below.

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export type Mode = "REPLAY" | "LIVE";
export type Role = "visitor" | "operator" | "approver";
export type Micros = number;

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

export interface Contract<T> {
  id: string;
  version: number;
  validate(value: unknown): Validation<T>;
}

/** A check appends issues for `value` found at JSON Pointer `path`. */
export type Check = (value: unknown, path: string, issues: ValidationIssue[]) => void;

export const MAX_DOCUMENT_CHARS = 12_000;
export const MAX_BODY_BYTES = 32 * 1024;

export class KernelError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly fieldErrors: Record<string, string> | undefined;
  constructor(
    code: string,
    message: string,
    status: number,
    retryable = false,
    fieldErrors?: Record<string, string>
  ) {
    super(message);
    this.name = "KernelError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.fieldErrors = fieldErrors;
  }
}

export function pointer(base: string, key: string | number): string {
  const token = String(key).replace(/~/g, "~0").replace(/\//g, "~1");
  return `${base}/${token}`;
}

export function issuesToFieldErrors(issues: ValidationIssue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of issues.slice(0, 50)) {
    const key = issue.path === "" ? "/" : issue.path;
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// Combinators
// ---------------------------------------------------------------------------

export function str(opts: { min?: number; max?: number; pattern?: RegExp } = {}): Check {
  return (value, path, issues) => {
    if (typeof value !== "string") {
      issues.push({ path, code: "type", message: "Expected a string." });
      return;
    }
    if (opts.min !== undefined && value.length < opts.min) {
      issues.push({ path, code: "too_short", message: `Must be at least ${opts.min} characters.` });
    }
    if (opts.max !== undefined && value.length > opts.max) {
      issues.push({ path, code: "too_long", message: `Must be at most ${opts.max} characters.` });
    }
    if (opts.pattern !== undefined && !opts.pattern.test(value)) {
      issues.push({ path, code: "pattern", message: "Does not match the required format." });
    }
  };
}

export function int(opts: { min?: number; max?: number } = {}): Check {
  return (value, path, issues) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      issues.push({ path, code: "integer", message: "Expected a safe integer." });
      return;
    }
    if (opts.min !== undefined && value < opts.min) {
      issues.push({ path, code: "minimum", message: `Must be at least ${opts.min}.` });
    }
    if (opts.max !== undefined && value > opts.max) {
      issues.push({ path, code: "maximum", message: `Must be at most ${opts.max}.` });
    }
  };
}

export function num(opts: { min?: number; max?: number } = {}): Check {
  return (value, path, issues) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({ path, code: "number", message: "Expected a finite number." });
      return;
    }
    if (opts.min !== undefined && value < opts.min) {
      issues.push({ path, code: "minimum", message: `Must be at least ${opts.min}.` });
    }
    if (opts.max !== undefined && value > opts.max) {
      issues.push({ path, code: "maximum", message: `Must be at most ${opts.max}.` });
    }
  };
}

export function bool(): Check {
  return (value, path, issues) => {
    if (typeof value !== "boolean") issues.push({ path, code: "type", message: "Expected a boolean." });
  };
}

export function literal(expected: string | number | boolean | null): Check {
  return (value, path, issues) => {
    if (value !== expected) {
      issues.push({ path, code: "literal", message: `Must equal ${JSON.stringify(expected)}.` });
    }
  };
}

export function oneOf(values: readonly (string | number)[]): Check {
  return (value, path, issues) => {
    if (!values.includes(value as string | number)) {
      issues.push({ path, code: "enum", message: `Must be one of: ${values.join(", ")}.` });
    }
  };
}

export function nullable(inner: Check): Check {
  return (value, path, issues) => {
    if (value === null) return;
    inner(value, path, issues);
  };
}

export function arr(inner: Check, opts: { min?: number; max?: number; unique?: boolean } = {}): Check {
  return (value, path, issues) => {
    if (!Array.isArray(value)) {
      issues.push({ path, code: "type", message: "Expected an array." });
      return;
    }
    if (opts.min !== undefined && value.length < opts.min) {
      issues.push({ path, code: "too_few", message: `Must contain at least ${opts.min} items.` });
    }
    if (opts.max !== undefined && value.length > opts.max) {
      issues.push({ path, code: "too_many", message: `Must contain at most ${opts.max} items.` });
      return;
    }
    if (opts.unique) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) {
          issues.push({ path, code: "duplicate", message: "Items must be unique." });
          break;
        }
        seen.add(key);
      }
    }
    value.forEach((item, index) => inner(item, pointer(path, index), issues));
  };
}

/** Exact object: rejects unknown keys and requires every listed key. */
export function obj(shape: Record<string, Check>): Check {
  return (value, path, issues) => {
    if (!isPlainObject(value)) {
      issues.push({ path, code: "type", message: "Expected an object." });
      return;
    }
    for (const key of Object.keys(value)) {
      if (!(key in shape)) {
        issues.push({ path: pointer(path, key), code: "unknown_key", message: "Unknown field." });
      }
    }
    for (const [key, check] of Object.entries(shape)) {
      if (!(key in value)) {
        issues.push({ path: pointer(path, key), code: "required", message: "Required field is missing." });
        continue;
      }
      check(value[key], pointer(path, key), issues);
    }
  };
}

/** Any JSON value; rejects non-finite numbers, undefined, and exotic objects. */
export function jsonValue(opts: { maxDepth?: number } = {}): Check {
  const maxDepth = opts.maxDepth ?? 20;
  const walk = (value: unknown, path: string, issues: ValidationIssue[], depth: number): void => {
    if (depth > maxDepth) {
      issues.push({ path, code: "depth", message: "Value is nested too deeply." });
      return;
    }
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) issues.push({ path, code: "number", message: "Expected a finite number." });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, pointer(path, i), issues, depth + 1));
      return;
    }
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, pointer(path, k), issues, depth + 1);
      return;
    }
    issues.push({ path, code: "type", message: "Expected a JSON value." });
  };
  return (value, path, issues) => walk(value, path, issues, 0);
}

export function refine(base: Check, rule: (value: any, path: string, issues: ValidationIssue[]) => void): Check {
  return (value, path, issues) => {
    const before = issues.length;
    base(value, path, issues);
    if (issues.length === before) rule(value, path, issues);
  };
}

export function defineContract<T>(id: string, version: number, check: Check): Contract<T> {
  return {
    id,
    version,
    validate(value: unknown): Validation<T> {
      const issues: ValidationIssue[] = [];
      check(value, "", issues);
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, value: value as T };
    },
  };
}

/** Validate or throw a 422 KernelError with JSON Pointer field errors. */
export function expectValid<T>(contract: Contract<T>, value: unknown, code = "CONTRACT_VIOLATION"): T {
  const result = contract.validate(value);
  if (!result.ok) {
    throw new KernelError(
      code,
      `Value does not satisfy contract ${contract.id} v${contract.version}.`,
      422,
      false,
      issuesToFieldErrors(result.issues)
    );
  }
  return result.value;
}

/** Parse persisted JSON text and validate it on read. */
export function readPersisted<T>(contract: Contract<T>, text: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KernelError("PERSISTED_JSON_INVALID", "Stored data could not be read.", 500);
  }
  const result = contract.validate(parsed);
  if (!result.ok) {
    throw new KernelError("PERSISTED_JSON_INVALID", "Stored data failed validation.", 500);
  }
  return result.value;
}

export const JsonContract: Contract<Json> = defineContract<Json>("json", 1, jsonValue());

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

/** Deterministic JSON: sorted object keys, no whitespace, finite numbers only. */
export function canonicalJson(value: Json): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new KernelError("CANONICAL_JSON", "Non-finite number.", 500);
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const v = (value as Record<string, Json | undefined>)[key];
      if (v === undefined) throw new KernelError("CANONICAL_JSON", "Undefined value.", 500);
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new KernelError("CANONICAL_JSON", "Unsupported value.", 500);
}

const encoder = new TextEncoder();

export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toHex(new Uint8Array(digest));
}

export async function hashJson(value: Json): Promise<string> {
  return sha256(canonicalJson(value));
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** Read a JSON request body with a byte limit. */
export async function parseJsonBody(request: Request, maxBytes: number = MAX_BODY_BYTES): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    throw new KernelError("BODY_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`, 413);
  }
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) {
    throw new KernelError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.", 415);
  }
  const buffer = new Uint8Array(await request.arrayBuffer());
  if (buffer.length > maxBytes) {
    throw new KernelError("BODY_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`, 413);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return JSON.parse(text);
  } catch {
    throw new KernelError("MALFORMED_JSON", "Request body is not valid JSON.", 400);
  }
}
