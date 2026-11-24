import type { DatabaseSync } from "node:sqlite";
import { TRANSACTION_STATES, type TransactionState } from "@proofmeter/shared";

/**
 * Durable payment journal (Issue #13 §2). Lives in the existing per-runtime MCP SQLite database (the
 * same connection as the AuditStore). One row per quote/requestId. It never stores private keys,
 * passwords or signed raw transactions: v1 keeps ambiguous transactions pending for reconciliation
 * instead of rebroadcasting them.
 *
 * Unresolved states block any new quote for the session until reconciled:
 *   signed, broadcast_unknown, pending, confirmed, rpc_verified, cross_verified, reconciliation_required
 */
export const UNRESOLVED_STATES: readonly TransactionState[] = [
  "signed",
  "broadcast_unknown",
  "pending",
  "confirmed",
  "rpc_verified",
  "cross_verified",
  "reconciliation_required",
];
const PRE_SIGN_STATES: readonly TransactionState[] = ["quoted", "validated", "simulated"];

export interface JournalRow {
  requestId: string;
  session: string;
  runtime: string;
  resource: string;
  providerUrl: string;
  chainId: number;
  vault: string;
  serviceId: string;
  serviceVersion: number;
  amountRaw: string;
  payee: string;
  state: TransactionState;
  calldataHash: string | null;
  nonce: number | null;
  gas: string | null;
  feePerGas: string | null;
  txHash: string | null;
  signBlock: string | null;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
}

export type NewJournalRow = Pick<
  JournalRow,
  | "requestId"
  | "session"
  | "runtime"
  | "resource"
  | "providerUrl"
  | "chainId"
  | "vault"
  | "serviceId"
  | "serviceVersion"
  | "amountRaw"
  | "payee"
>;

const now = () => Math.floor(Date.now() / 1000);
const states = TRANSACTION_STATES.map((s) => `'${s}'`).join(",");

export class PaymentJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS payment_journal (
        request_id TEXT PRIMARY KEY, session TEXT NOT NULL, runtime TEXT NOT NULL, resource TEXT NOT NULL,
        provider_url TEXT NOT NULL, chain_id INTEGER NOT NULL, vault TEXT NOT NULL, service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL, amount_raw TEXT NOT NULL, payee TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (${states})),
        calldata_hash TEXT, nonce INTEGER, gas TEXT, fee_per_gas TEXT, tx_hash TEXT UNIQUE, sign_block TEXT,
        reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS payment_journal_session ON payment_journal(session, state);
      CREATE TABLE IF NOT EXISTS payment_journal_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
        at INTEGER NOT NULL, note TEXT);`);
  }

  insertQuoted(r: NewJournalRow): void {
    const t = now();
    this.db
      .prepare(
        `INSERT INTO payment_journal (request_id, session, runtime, resource, provider_url, chain_id, vault,
         service_id, service_version, amount_raw, payee, state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'quoted',?,?)`,
      )
      .run(
        r.requestId.toLowerCase(),
        r.session.toLowerCase(),
        r.runtime,
        r.resource,
        r.providerUrl,
        r.chainId,
        r.vault.toLowerCase(),
        r.serviceId.toLowerCase(),
        r.serviceVersion,
        r.amountRaw,
        r.payee.toLowerCase(),
        t,
        t,
      );
    this.log(r.requestId, null, "quoted");
  }

  /**
   * Guarded transition: only applies if the row is currently in one of `from`. Returns false
   * otherwise (concurrent or stale transition), so callers never overwrite a newer state.
   */
  transition(
    requestId: string,
    from: readonly TransactionState[],
    to: TransactionState,
    fields: Partial<
      Pick<JournalRow, "calldataHash" | "nonce" | "gas" | "feePerGas" | "txHash" | "signBlock" | "reason">
    > = {},
  ): boolean {
    const cur = this.get(requestId);
    if (!cur || !from.includes(cur.state)) return false;
    const sets = ["state = ?", "updated_at = ?"];
    const vals: (string | number | null)[] = [to, now()];
    const col: Record<string, string> = {
      calldataHash: "calldata_hash",
      nonce: "nonce",
      gas: "gas",
      feePerGas: "fee_per_gas",
      txHash: "tx_hash",
      signBlock: "sign_block",
      reason: "reason",
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      sets.push(`${col[k]} = ?`);
      vals.push(k === "txHash" && typeof v === "string" ? v.toLowerCase() : (v as string | number | null));
    }
    const res = this.db
      .prepare(
        `UPDATE payment_journal SET ${sets.join(", ")} WHERE request_id = ? AND state IN (${from.map(() => "?").join(",")})`,
      )
      .run(...vals, requestId.toLowerCase(), ...from);
    if (Number(res.changes) !== 1) return false;
    this.log(requestId, cur.state, to, fields.reason ?? undefined);
    return true;
  }

  get(requestId: string): JournalRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM payment_journal WHERE request_id = ?")
      .get(requestId.toLowerCase()) as Record<string, unknown> | undefined;
    return r ? map(r) : undefined;
  }

  /** Rows that may have charged the session and are not settled: they block new quotes. */
  unresolved(session: string): JournalRow[] {
    return this.bySession(session, UNRESOLVED_STATES);
  }

  /** Pre-signing rows left behind by a crash; nothing was signed, so they can be closed safely. */
  abandonedPreSign(session: string): JournalRow[] {
    return this.bySession(session, PRE_SIGN_STATES);
  }

  transitions(requestId: string): Array<{ from: string | null; to: string; note: string | null }> {
    return (
      this.db
        .prepare(
          "SELECT from_state, to_state, note FROM payment_journal_transitions WHERE request_id = ? ORDER BY id",
        )
        .all(requestId.toLowerCase()) as Array<Record<string, unknown>>
    ).map((r) => ({
      from: (r.from_state as string | null) ?? null,
      to: String(r.to_state),
      note: (r.note as string | null) ?? null,
    }));
  }

  private bySession(session: string, s: readonly TransactionState[]): JournalRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM payment_journal WHERE session = ? AND state IN (${s.map(() => "?").join(",")})
           ORDER BY created_at, rowid`,
        )
        .all(session.toLowerCase(), ...s) as Array<Record<string, unknown>>
    ).map(map);
  }

  private log(requestId: string, from: TransactionState | null, to: TransactionState, note?: string) {
    this.db
      .prepare(
        "INSERT INTO payment_journal_transitions (request_id, from_state, to_state, at, note) VALUES (?,?,?,?,?)",
      )
      .run(requestId.toLowerCase(), from, to, now(), note ?? null);
  }
}

function map(r: Record<string, unknown>): JournalRow {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    requestId: String(r.request_id),
    session: String(r.session),
    runtime: String(r.runtime),
    resource: String(r.resource),
    providerUrl: String(r.provider_url),
    chainId: Number(r.chain_id),
    vault: String(r.vault),
    serviceId: String(r.service_id),
    serviceVersion: Number(r.service_version),
    amountRaw: String(r.amount_raw),
    payee: String(r.payee),
    state: r.state as TransactionState,
    calldataHash: s("calldata_hash"),
    nonce: r.nonce === null || r.nonce === undefined ? null : Number(r.nonce),
    gas: s("gas"),
    feePerGas: s("fee_per_gas"),
    txHash: s("tx_hash"),
    signBlock: s("sign_block"),
    reason: s("reason"),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
