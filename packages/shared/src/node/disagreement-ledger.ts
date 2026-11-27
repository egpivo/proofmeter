import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DISAGREEMENT_SCHEMA_VERSION,
  type DisagreementInput,
  DisagreementInputSchema,
  type DisagreementRecord,
  type DisagreementResolution,
  type DisagreementSink,
  RECOVERY_SCHEMA_VERSION,
  type RecoveryInput,
} from "../disagreement.js";

/**
 * Persistent, append-only H6 disagreement ledger (SQLite). It is a SEPARATE database from the payment
 * journal and the Provider's quote store. Records and resolutions are only ever inserted: UPDATE and DELETE
 * are refused by triggers, so history is never overwritten. Status is derived from the latest resolution.
 *
 * NOT tamper-proof: the triggers stop accidental or application-level rewrites, but anyone with write access
 * to the file can drop the triggers or edit it with another SQLite client. Integrity against a local
 * adversary would need signing or an external anchor, which is out of scope.
 */
/** Tables that identify a payment journal, audit store, quote store or telemetry database. */
const FOREIGN_TABLES = [
  "payment_journal",
  "payment_attempts",
  "session_leases",
  "audits",
  "quotes",
  "attempts",
];

export class DisagreementLedger implements DisagreementSink {
  readonly db: DatabaseSync;
  constructor(path: string, opts: { mustNotAlias?: string[] } = {}) {
    for (const other of opts.mustNotAlias ?? [])
      if (sameFile(path, other)) throw new Error("disagreement ledger path aliases a payment/quote database");
    this.db = new DatabaseSync(path);
    const foreign = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${FOREIGN_TABLES.map(() => "?").join(",")})`,
      )
      .all(...FOREIGN_TABLES) as { name: string }[];
    if (foreign.length > 0) {
      this.db.close();
      throw new Error(`disagreement ledger path is an existing payment/quote database (${foreign[0]?.name})`);
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO ledger_meta (key, value) VALUES ('schema', '${DISAGREEMENT_SCHEMA_VERSION}');
      CREATE TABLE IF NOT EXISTS disagreements (
        id TEXT PRIMARY KEY, schema TEXT NOT NULL, type TEXT NOT NULL, correlation_id TEXT NOT NULL,
        request_id TEXT NOT NULL, tx_hash TEXT, chain_id INTEGER NOT NULL, vault TEXT NOT NULL,
        recorded_by TEXT NOT NULL, sources TEXT NOT NULL, fields TEXT NOT NULL, reason_code TEXT NOT NULL,
        evidence_refs TEXT NOT NULL, observed_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS disagreements_request ON disagreements(request_id);
      CREATE TABLE IF NOT EXISTS disagreement_resolutions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, disagreement_id TEXT NOT NULL REFERENCES disagreements(id),
        at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('resolved','unresolved')),
        resolution TEXT NOT NULL, evidence_refs TEXT NOT NULL, resolved_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recoveries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, schema TEXT NOT NULL, request_id TEXT NOT NULL,
        tx_hash TEXT NOT NULL, chain_id INTEGER NOT NULL, vault TEXT NOT NULL, recorded_by TEXT NOT NULL,
        from_state TEXT NOT NULL, to_state TEXT NOT NULL, method TEXT NOT NULL, evidence_refs TEXT NOT NULL,
        at INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS disagreements_no_update BEFORE UPDATE ON disagreements
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS disagreements_no_delete BEFORE DELETE ON disagreements
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS resolutions_no_update BEFORE UPDATE ON disagreement_resolutions
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS resolutions_no_delete BEFORE DELETE ON disagreement_resolutions
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS recoveries_no_update BEFORE UPDATE ON recoveries
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS recoveries_no_delete BEFORE DELETE ON recoveries
        BEGIN SELECT RAISE(ABORT, 'disagreement ledger is append-only'); END;`);
  }

  record(input: DisagreementInput): string {
    const d = DisagreementInputSchema.parse(input);
    const id = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO disagreements (id, schema, type, correlation_id, request_id, tx_hash, chain_id, vault,
          recorded_by, sources, fields, reason_code, evidence_refs, observed_at, recorded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        DISAGREEMENT_SCHEMA_VERSION,
        d.type,
        d.correlationId.toLowerCase(),
        d.requestId.toLowerCase(),
        d.txHash?.toLowerCase() ?? null,
        d.chainId,
        d.vault.toLowerCase(),
        d.recordedBy,
        JSON.stringify(d.sources),
        JSON.stringify(d.fields),
        d.reasonCode,
        JSON.stringify(d.evidenceRefs),
        d.observedAt ?? now,
        now,
      );
    return id;
  }

  /** Appends a resolution entry. It never edits the disagreement and never authorizes a payment. */
  resolve(
    id: string,
    r: {
      status?: "resolved" | "unresolved";
      resolution: string;
      evidenceRefs?: string[];
      resolvedBy: string;
    },
  ): DisagreementResolution {
    const exists = this.db.prepare("SELECT 1 FROM disagreements WHERE id = ?").get(id);
    if (!exists) throw new Error("unknown disagreement");
    const at = Math.floor(Date.now() / 1000);
    const status = r.status ?? "resolved";
    this.db
      .prepare(
        `INSERT INTO disagreement_resolutions (disagreement_id, at, status, resolution, evidence_refs, resolved_by)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(id, at, status, r.resolution, JSON.stringify(r.evidenceRefs ?? []), r.resolvedBy);
    return {
      at,
      status,
      resolution: r.resolution,
      evidenceRefs: r.evidenceRefs ?? [],
      resolvedBy: r.resolvedBy,
      authorizesPayment: false,
    };
  }

  recordRecovery(r: RecoveryInput): void {
    this.db
      .prepare(
        `INSERT INTO recoveries (schema, request_id, tx_hash, chain_id, vault, recorded_by, from_state, to_state,
          method, evidence_refs, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        RECOVERY_SCHEMA_VERSION,
        r.requestId.toLowerCase(),
        r.txHash.toLowerCase(),
        r.chainId,
        r.vault.toLowerCase(),
        r.recordedBy,
        r.fromState,
        r.toState,
        r.method,
        JSON.stringify(r.evidenceRefs ?? []),
        Math.floor(Date.now() / 1000),
      );
  }

  list(filter: { requestId?: string; status?: "unresolved" | "resolved" } = {}): DisagreementRecord[] {
    const rows = (
      filter.requestId
        ? this.db
            .prepare("SELECT * FROM disagreements WHERE request_id = ? ORDER BY recorded_at, rowid")
            .all(filter.requestId.toLowerCase())
        : this.db.prepare("SELECT * FROM disagreements ORDER BY recorded_at, rowid").all()
    ) as Record<string, unknown>[];
    const out = rows.map((r) => this.map(r));
    return filter.status ? out.filter((d) => d.status === filter.status) : out;
  }

  recoveries(requestId?: string): Array<RecoveryInput & { schema: string; at: number }> {
    const rows = (
      requestId
        ? this.db
            .prepare("SELECT * FROM recoveries WHERE request_id = ? ORDER BY seq")
            .all(requestId.toLowerCase())
        : this.db.prepare("SELECT * FROM recoveries ORDER BY seq").all()
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      schema: String(r.schema),
      requestId: String(r.request_id),
      txHash: String(r.tx_hash),
      chainId: Number(r.chain_id),
      vault: String(r.vault),
      recordedBy: String(r.recorded_by),
      fromState: String(r.from_state),
      toState: String(r.to_state),
      method: String(r.method),
      evidenceRefs: JSON.parse(String(r.evidence_refs)),
      at: Number(r.at),
    }));
  }

  private map(r: Record<string, unknown>): DisagreementRecord {
    const res = (
      this.db
        .prepare("SELECT * FROM disagreement_resolutions WHERE disagreement_id = ? ORDER BY seq")
        .all(String(r.id)) as Record<string, unknown>[]
    ).map(
      (x): DisagreementResolution => ({
        at: Number(x.at),
        status: x.status as "resolved" | "unresolved",
        resolution: String(x.resolution),
        evidenceRefs: JSON.parse(String(x.evidence_refs)),
        resolvedBy: String(x.resolved_by),
        authorizesPayment: false,
      }),
    );
    return {
      schema: DISAGREEMENT_SCHEMA_VERSION,
      id: String(r.id),
      type: r.type as DisagreementRecord["type"],
      correlationId: String(r.correlation_id),
      requestId: String(r.request_id),
      txHash: (r.tx_hash as string | null) ?? null,
      chainId: Number(r.chain_id),
      vault: String(r.vault),
      recordedBy: String(r.recorded_by),
      sources: JSON.parse(String(r.sources)),
      fields: JSON.parse(String(r.fields)),
      reasonCode: String(r.reason_code),
      evidenceRefs: JSON.parse(String(r.evidence_refs)),
      observedAt: Number(r.observed_at),
      status: res.at(-1)?.status ?? "unresolved",
      resolutions: res,
    };
  }

  close(): void {
    this.db.close();
  }
}

/** Same file after resolving symlinks (the parent directory when the file does not exist yet). */
function sameFile(a: string, b: string): boolean {
  const canon = (p: string) => {
    const abs = resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      try {
        return resolve(realpathSync(dirname(abs)), abs.slice(dirname(abs).length + 1));
      } catch {
        return abs;
      }
    }
  };
  return canon(a) === canon(b);
}
