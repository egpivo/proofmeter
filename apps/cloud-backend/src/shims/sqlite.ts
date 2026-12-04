/**
 * node:sqlite (DatabaseSync subset) on one SqlStorage. Every database PATH becomes a namespace: its tables,
 * indexes and triggers get a per-path prefix, so stores that were separate files stay separate (and two vault
 * indexes with identical table names never collide). Same path = same namespace (the Provider reads the
 * registry the Tenant API writes, exactly as with the shared file).
 *
 * Differences from node:sqlite, all deliberate:
 * - explicit BEGIN/COMMIT/SAVEPOINT are refused (Durable Object rule); use transactionSync() via atomic().
 * - PRAGMA journal_mode is remembered per path and answered; busy_timeout is accepted and ignored.
 * - bigint bindings are converted when they are safe integers, otherwise refused.
 */
import { splitStatements, sqlBackend } from "./sql-backend.js";

const META = "__pm_files";
let metaReady = false;

function meta() {
  const b = sqlBackend();
  if (!metaReady) {
    b.exec(`CREATE TABLE IF NOT EXISTS ${META} (path TEXT PRIMARY KEY, prefix TEXT NOT NULL,
      journal TEXT NOT NULL DEFAULT 'delete', names TEXT NOT NULL DEFAULT '[]')`);
    metaReady = true;
  }
  return b;
}

/** Test hook: forget the cached meta-table state (a new backend was installed). */
export function resetSqliteShim(): void {
  metaReady = false;
}

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

interface FileRow {
  path: string;
  prefix: string;
  journal: string;
  names: string;
}

export function fileRow(path: string): FileRow | undefined {
  return meta().exec(`SELECT path, prefix, journal, names FROM ${META} WHERE path = ?`, path).toArray()[0] as
    | FileRow
    | undefined;
}

/** Virtual-file view used by the node:fs shim. */
export function virtualFileExists(path: string): boolean {
  return fileRow(path) !== undefined;
}

/** Drops every object of a path's namespace (node:fs rmSync of a database file). */
export function dropVirtualFile(path: string): void {
  const f = fileRow(path);
  if (!f) return;
  const b = meta();
  const objs = b
    .exec(
      "SELECT type, name FROM sqlite_master WHERE name LIKE ? AND type IN ('table','index','trigger')",
      `${f.prefix}%`,
    )
    .toArray() as Array<{ type: string; name: string }>;
  for (const t of objs.filter((o) => o.type === "trigger")) b.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
  for (const t of objs.filter((o) => o.type === "table")) b.exec(`DROP TABLE IF EXISTS "${t.name}"`);
  b.exec(`DELETE FROM ${META} WHERE path = ?`, path);
}

const CREATE_NAME =
  /^\s*CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)/i;
const TX = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const JOURNAL = /^\s*PRAGMA\s+journal_mode\s*(?:=\s*([A-Za-z]+))?\s*$/i;
const IGNORED_PRAGMA = /^\s*PRAGMA\s+(busy_timeout|synchronous|locking_mode)\b/i;
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;

function toBind(v: unknown): unknown {
  if (typeof v === "bigint") {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER))
      throw new RangeError("sqlite shim: bigint binding outside the safe integer range");
    return Number(v);
  }
  if (typeof v === "boolean")
    throw new TypeError("sqlite shim: boolean bindings are not supported by node:sqlite");
  return v;
}

/** Mirrors node:sqlite's constraint errors (errcode + message) without the namespace prefix. */
function normaliseError(e: unknown, prefix: string): never {
  const err = e instanceof Error ? e : new Error(String(e));
  const msg = err.message
    .split(prefix)
    .join("")
    .replace(/:\s*SQLITE_[A-Z_]+$/, "");
  const out = new Error(msg) as Error & { errcode?: number; code?: string };
  const x = err as Error & { errcode?: number };
  if (typeof x.errcode === "number") out.errcode = x.errcode;
  else if (/UNIQUE constraint failed/.test(msg)) out.errcode = 2067;
  else if (/FOREIGN KEY constraint failed/.test(msg)) out.errcode = 787;
  else if (/constraint failed/.test(msg)) out.errcode = 19;
  out.code = "ERR_SQLITE_ERROR";
  throw out;
}

export class StatementSync {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  run(...b: unknown[]) {
    this.db.execOne(this.sql, b);
    const r = sqlBackend().exec("SELECT changes() AS c, last_insert_rowid() AS r").toArray()[0] as {
      c: number;
      r: number;
    };
    return { changes: r.c, lastInsertRowid: r.r };
  }
  get(...b: unknown[]) {
    return this.db.execOne(this.sql, b)[0];
  }
  all(...b: unknown[]) {
    return this.db.execOne(this.sql, b);
  }
  iterate(...b: unknown[]) {
    return this.db.execOne(this.sql, b)[Symbol.iterator]();
  }
}

export class DatabaseSync {
  private open = true;
  private readonly prefix: string;
  private names: Set<string>;
  private readonly readOnly: boolean;

  constructor(
    private readonly path: string,
    opts: { readOnly?: boolean } = {},
  ) {
    this.readOnly = !!opts.readOnly;
    let f = fileRow(path);
    if (!f) {
      if (this.readOnly) throw Object.assign(new Error("unable to open database file"), { errcode: 14 });
      meta().exec(`INSERT INTO ${META} (path, prefix) VALUES (?, ?)`, path, `p${fnv(path)}_`);
      f = fileRow(path) as FileRow;
    }
    this.prefix = f.prefix;
    this.names = new Set(JSON.parse(f.names) as string[]);
  }

  get isOpen(): boolean {
    return this.open;
  }

  private assertOpen() {
    if (!this.open) throw new Error("database is not open");
  }

  /** Rewrites identifiers of this namespace (outside quotes, not after a '.' qualifier). */
  private rewrite(stmt: string): string {
    const m = CREATE_NAME.exec(stmt);
    if (m?.[1] && !this.names.has(m[1].toLowerCase())) {
      this.names.add(m[1].toLowerCase());
      meta().exec(`UPDATE ${META} SET names = ? WHERE path = ?`, JSON.stringify([...this.names]), this.path);
    }
    let out = "";
    let q: string | null = null;
    for (let i = 0; i < stmt.length; i++) {
      const c = stmt[i] as string;
      if (q) {
        out += c;
        if (c === q) q = null;
        continue;
      }
      if (c === "'") {
        q = c;
        out += c;
        continue;
      }
      if (/[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_$]/.test(stmt[i - 1] as string))) {
        let j = i;
        while (j < stmt.length && /[A-Za-z0-9_]/.test(stmt[j] as string)) j++;
        const word = stmt.slice(i, j);
        const prev = stmt.slice(0, i).trimEnd().slice(-1);
        const lw = word.toLowerCase();
        if ((lw === "sqlite_master" || lw === "sqlite_schema") && prev !== ".") out += this.schemaView();
        else out += this.names.has(lw) && prev !== "." ? this.prefix + word : word;
        i = j - 1;
        continue;
      }
      out += c;
    }
    return out;
  }

  /** This namespace's view of the schema table: own objects only, names without the prefix. */
  private schemaView(): string {
    const p = this.prefix;
    const n = p.length;
    const auto = `sqlite_autoindex_${p}`;
    return `(SELECT type, replace(name, '${p}', '') AS name, replace(tbl_name, '${p}', '') AS tbl_name, rootpage,
      replace(sql, '${p}', '') AS sql FROM sqlite_master
      WHERE substr(name, 1, ${n}) = '${p}' OR substr(name, 1, ${auto.length}) = '${auto}')`;
  }

  execOne(sql: string, binds: unknown[]): Record<string, unknown>[] {
    this.assertOpen();
    const j = JOURNAL.exec(sql);
    if (j) {
      if (j[1]) {
        meta().exec(`UPDATE ${META} SET journal = ? WHERE path = ?`, j[1].toLowerCase(), this.path);
        return [{ journal_mode: j[1].toLowerCase() }];
      }
      return [{ journal_mode: fileRow(this.path)?.journal ?? "delete" }];
    }
    if (IGNORED_PRAGMA.test(sql)) return [];
    if (TX.test(sql)) throw new Error("sqlite shim: explicit transactions are not available; use atomic()");
    if (this.readOnly && WRITE.test(sql))
      throw Object.assign(new Error("attempt to write a readonly database"), { errcode: 8 });
    try {
      return sqlBackend()
        .exec(this.rewrite(sql), ...binds.map(toBind))
        .toArray();
    } catch (e) {
      return normaliseError(e, this.prefix);
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    for (const stmt of splitStatements(sql)) this.execOne(stmt, []);
  }

  prepare(sql: string): StatementSync {
    this.assertOpen();
    return new StatementSync(this, sql);
  }

  /** Atomic section (used by @proofmeter/shared atomic()); rolls back everything if fn throws. */
  transactionSync<T>(fn: () => T): T {
    this.assertOpen();
    return sqlBackend().transactionSync(fn);
  }

  close(): void {
    if (!this.open) throw new Error("database is not open");
    this.open = false;
  }
}

export default { DatabaseSync, StatementSync };
