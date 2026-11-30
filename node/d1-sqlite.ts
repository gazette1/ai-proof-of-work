// A small D1-compatible adapter over Node's built-in node:sqlite (DatabaseSync).
// Used by tests and the local server so that store-d1.ts runs real SQL.
// Semantics matched: prepare/bind/first/all/run, batch as one transaction
// with rollback on any error, exec for migrations. Every asynchronous call
// yields once before executing, so concurrent callers interleave between
// statements and batches the way independent D1 requests do.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

type Bindable = string | number | null;

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

export class SqliteD1Statement implements D1PreparedStatement {
  readonly owner: SqliteD1Database;
  readonly sql: string;
  readonly params: Bindable[];

  constructor(owner: SqliteD1Database, sql: string, params: Bindable[] = []) {
    this.owner = owner;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: Bindable[]): D1PreparedStatement {
    for (const v of values) {
      if (v !== null && typeof v !== "string" && typeof v !== "number") {
        throw new TypeError("D1 bind accepts only string, number, or null.");
      }
      if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("D1 bind rejects non-finite numbers.");
    }
    return new SqliteD1Statement(this.owner, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    await this.owner.enter();
    const row = this.owner.db.prepare(this.sql).get(...this.params);
    return (row as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    await this.owner.enter();
    return this.allSync<T>();
  }

  async run(): Promise<D1Result> {
    await this.owner.enter();
    return this.runSync();
  }

  allSync<T>(): D1Result<T> {
    const rows = this.owner.db.prepare(this.sql).all(...this.params) as T[];
    return { results: rows, success: true, meta: { changes: 0, last_row_id: 0, duration: 0 } };
  }

  runSync(): D1Result {
    const stmt = this.owner.db.prepare(this.sql);
    if (/^\s*(select|with)\b/i.test(this.sql)) {
      const rows = stmt.all(...this.params);
      return { results: rows, success: true, meta: { changes: 0, last_row_id: 0, duration: 0 } };
    }
    const info = stmt.run(...this.params);
    return {
      results: [],
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), duration: 0 },
    };
  }
}

export class SqliteD1Database implements D1Database {
  readonly db: DatabaseSync;
  /** When true every call throws, simulating D1 being unavailable. */
  failing = false;
  /** Count of statements executed; useful for diagnostics. */
  statements = 0;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  static withMigrations(paths: string[], path = ":memory:"): SqliteD1Database {
    const d1 = new SqliteD1Database(path);
    for (const p of paths) d1.db.exec(readFileSync(p, "utf8"));
    return d1;
  }

  async enter(): Promise<void> {
    await yieldTurn();
    if (this.failing) throw new Error("D1_UNAVAILABLE: simulated storage failure");
    this.statements += 1;
  }

  prepare(sql: string): D1PreparedStatement {
    return new SqliteD1Statement(this, sql);
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    await this.enter();
    const results: D1Result[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of statements) {
        if (!(s instanceof SqliteD1Statement)) throw new TypeError("Foreign statement in batch.");
        results.push(s.runSync());
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return results;
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    await this.enter();
    this.db.exec(sql);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this.db.close();
  }
}
