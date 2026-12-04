/**
 * The storage the node:sqlite shim runs on: a Durable Object's SqlStorage in production, or a Node emulation
 * that enforces the same restrictions (tests). One backend per process / Durable Object.
 */
export interface SqlCursorLike {
  toArray(): Record<string, unknown>[];
  [Symbol.iterator](): Iterator<Record<string, unknown>>;
}
export interface SqlBackend {
  exec(sql: string, ...binds: unknown[]): SqlCursorLike;
  transactionSync<T>(fn: () => T): T;
}

let backend: SqlBackend | undefined;

export function setSqlBackend(b: SqlBackend): void {
  backend = b;
}

export function sqlBackend(): SqlBackend {
  backend ??= nodeEmulatedBackend();
  return backend;
}

/** Same refusals as Durable Object SqlStorage (verified in workerd): explicit transactions and journal PRAGMAs. */
const FORBIDDEN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const UNAUTHORIZED_PRAGMA = /^\s*PRAGMA\s+(journal_mode|busy_timeout|synchronous|locking_mode)\b/i;

/** Wraps a DO SqlStorage + its transactionSync. */
export function durableObjectBackend(storage: {
  sql: { exec(sql: string, ...b: unknown[]): SqlCursorLike };
  transactionSync<T>(fn: () => T): T;
}): SqlBackend {
  return {
    exec: (sql, ...b) => storage.sql.exec(sql, ...b),
    transactionSync: (fn) => storage.transactionSync(fn),
  };
}

/** Node emulation over one in-memory node:sqlite database, with the Durable Object restrictions. */
export function nodeEmulatedBackend(): SqlBackend {
  // the shim aliases "node:sqlite" for package sources; reach the real module directly
  const real = (process as unknown as { getBuiltinModule(m: string): unknown }).getBuiltinModule(
    "node:sqlite",
  ) as { DatabaseSync: new (p: string) => RealDb };
  const db = new real.DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  let depth = 0;
  const check = (sql: string, binds: unknown[]) => {
    for (const stmt of splitStatements(sql)) {
      if (FORBIDDEN.test(stmt) && !/^\s*BEGIN\s+SELECT/i.test(stmt))
        throw new Error(
          "To execute a transaction, please use the state.storage.transactionSync() API instead",
        );
      if (UNAUTHORIZED_PRAGMA.test(stmt)) throw new Error("not authorized: SQLITE_AUTH");
    }
    for (const b of binds)
      if (typeof b === "bigint") throw new TypeError("Cannot convert a BigInt value to a number");
  };
  return {
    exec(sql, ...binds) {
      check(sql, binds);
      const parts = splitStatements(sql);
      if (parts.length > 1) {
        if (binds.length) throw new Error("bindings are only supported for a single statement");
        db.exec(sql);
        return cursor([]);
      }
      const st = db.prepare(sql);
      if (st.columns().length > 0) return cursor(st.all(...(binds as never[])) as Record<string, unknown>[]);
      st.run(...(binds as never[]));
      return cursor([]);
    },
    transactionSync(fn) {
      const sp = `sp${depth++}`;
      db.exec(depth === 1 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
      try {
        const r = fn();
        db.exec(depth === 1 ? "COMMIT" : `RELEASE ${sp}`);
        return r;
      } catch (e) {
        db.exec(depth === 1 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
}

interface RealDb {
  exec(s: string): void;
  prepare(s: string): { columns(): unknown[]; all(...b: never[]): unknown[]; run(...b: never[]): unknown };
}

function cursor(rows: Record<string, unknown>[]): SqlCursorLike {
  return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
}

/** Splits on top-level semicolons, ignoring quoted text and trigger bodies (BEGIN … END). */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  let depth = 0;
  const words = /[A-Za-z_]+/y;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i] as string;
    if (q) {
      cur += c;
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      q = c;
      cur += c;
      continue;
    }
    if (/[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1] as string))) {
      words.lastIndex = i;
      const m = words.exec(sql);
      if (m) {
        const w = m[0].toUpperCase();
        // a trigger body: CREATE TRIGGER ... BEGIN ... END;
        if (w === "BEGIN" && /CREATE\s+TRIGGER/i.test(cur)) depth++;
        else if (w === "END" && depth > 0) depth--;
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === ";" && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
