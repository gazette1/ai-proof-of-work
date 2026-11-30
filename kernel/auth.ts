// Passcodes, cookies, CSRF, session rotation, and IP hashing.
// Only token hashes are persisted. The CSRF token is derived from the session
// token, so it can be reissued without being stored.

import { KernelError, sha256, toHex } from "./contracts.ts";
import type { Role } from "./contracts.ts";
import type { Actor, Clock, IdGenerator, SessionRecord, StateStore } from "./state.ts";

export const SESSION_COOKIE = "pow_session";
const encoder = new TextEncoder();

export const systemClock: Clock = { now: () => Date.now() };

/** Random, collision-resistant identifiers for production use. */
export class RandomIds implements IdGenerator {
  next(prefix: string): string {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
  }
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let bin = "";
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function csrfFor(sessionToken: string): Promise<string> {
  return sha256(`csrf:${sessionToken}`);
}

/** Compare two strings through fixed-length digests without early exit. */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export const MIN_PASSCODE_LENGTH = 16;

export function passcodeConfigured(expected: string | undefined): expected is string {
  return typeof expected === "string" && expected.length >= MIN_PASSCODE_LENGTH;
}

export async function verifyPasscode(candidate: string, expected: string | undefined): Promise<boolean> {
  if (!passcodeConfigured(expected)) {
    await constantTimeEqual(candidate, "unconfigured-passcode-placeholder");
    return false;
  }
  return constantTimeEqual(candidate, expected);
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

export function cookiePath(basePath: string): string {
  return basePath === "" ? "/" : basePath;
}

export function sessionCookie(token: string, basePath: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=${cookiePath(basePath)}; Max-Age=${maxAgeSeconds}; Secure; HttpOnly; SameSite=Strict`;
}

export function clearedSessionCookie(basePath: string): string {
  return `${SESSION_COOKIE}=; Path=${cookiePath(basePath)}; Max-Age=0; Secure; HttpOnly; SameSite=Strict`;
}

/** Daily rotating keyed hash of a client address. Raw addresses are never stored. */
export async function hashClientAddress(address: string, now: number, key: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const day = new Date(now).toISOString().slice(0, 10);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(`${day}|${address}`));
  return toHex(new Uint8Array(sig));
}

export interface IssuedSession {
  token: string;
  csrfToken: string;
  record: SessionRecord;
  actor: Actor;
}

export class SessionService {
  private readonly store: StateStore;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly ttlMs: number;

  constructor(store: StateStore, clock: Clock, ids: IdGenerator, ttlMs: number) {
    this.store = store;
    this.clock = clock;
    this.ids = ids;
    this.ttlMs = ttlMs;
  }

  async issue(role: Role): Promise<IssuedSession> {
    const token = randomToken();
    const csrfToken = await csrfFor(token);
    const now = this.clock.now();
    const record: SessionRecord = {
      id: this.ids.next("ses"),
      tokenHash: await sha256(token),
      role,
      csrfHash: await sha256(csrfToken),
      createdAt: now,
      expiresAt: now + this.ttlMs,
      revokedAt: null,
    };
    await this.store.createSession(record);
    return { token, csrfToken, record, actor: { sessionId: record.id, role, expiresAt: record.expiresAt } };
  }

  /** Returns the live session for a token, or null when absent, revoked, or expired. */
  async resolve(token: string | undefined): Promise<{ record: SessionRecord; actor: Actor; csrfToken: string } | null> {
    if (!token || token.length < 20 || token.length > 100) return null;
    const record = await this.store.getSessionByTokenHash(await sha256(token));
    if (!record || record.revokedAt !== null || record.expiresAt <= this.clock.now()) return null;
    return { record, actor: { sessionId: record.id, role: record.role, expiresAt: record.expiresAt }, csrfToken: await csrfFor(token) };
  }

  async checkCsrf(record: SessionRecord, presented: string | null): Promise<void> {
    if (!presented || presented.length > 128) throw new KernelError("CSRF_INVALID", "The request is missing a valid CSRF token.", 403);
    const ok = await constantTimeEqual(await sha256(presented), record.csrfHash);
    if (!ok) throw new KernelError("CSRF_INVALID", "The request is missing a valid CSRF token.", 403);
  }

  async revoke(record: SessionRecord): Promise<void> {
    await this.store.revokeSession(record.id, this.clock.now());
  }
}
