import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PaymentJournal } from "../src/journal.js";

const row = (id: string) => ({
  requestId: id,
  session: "0x00000000000000000000000000000000000000aa",
  runtime: "t",
  resource: "/r",
  providerUrl: "http://p",
  chainId: 31337,
  vault: "0x00000000000000000000000000000000000000bb",
  serviceId: `0x${"cc".repeat(32)}`,
  serviceVersion: 1,
  amountRaw: "100",
  payee: "0x00000000000000000000000000000000000000dd",
});

describe("PaymentJournal durability", () => {
  it("a transition and its history entry commit together (failure leaves both unchanged)", () => {
    const db = new DatabaseSync(":memory:");
    const j = new PaymentJournal(db);
    const id = `0x${"01".repeat(32)}`;
    j.insertQuoted(row(id));
    db.exec("DROP TABLE payment_journal_transitions"); // history write will fail
    expect(() => j.transition(id, ["quoted"], "validated")).toThrow();
    expect(j.get(id)?.state).toBe("quoted"); // state change rolled back with it
  });

  it("signing appends an attempt atomically; a retry keeps the earlier attempt's evidence", () => {
    const j = new PaymentJournal(new DatabaseSync(":memory:"));
    const id = `0x${"02".repeat(32)}`;
    j.insertQuoted(row(id));
    j.transition(id, ["quoted"], "validated");
    j.transition(id, ["validated"], "simulated");
    j.transition(id, ["simulated"], "signed", { txHash: `0x${"a1".repeat(32)}`, nonce: 7 });
    j.transition(id, ["signed"], "pending");
    j.transition(id, ["pending"], "reverted");
    j.transition(id, ["reverted"], "retry_ready");
    j.transition(id, ["retry_ready"], "validated");
    j.transition(id, ["validated"], "simulated");
    j.transition(id, ["simulated"], "signed", { txHash: `0x${"a2".repeat(32)}`, nonce: 8 });
    expect(j.get(id)).toMatchObject({ attempt: 2, txHash: `0x${"a2".repeat(32)}`, nonce: 8 });
    expect(j.attempts(id).map((a) => [a.attempt, a.txHash, a.nonce])).toEqual([
      [1, `0x${"a1".repeat(32)}`, 7],
      [2, `0x${"a2".repeat(32)}`, 8],
    ]);
  });

  it("migrates a v1 (dd864ef) journal without losing rows, and backfills attempt history", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE payment_journal (
        request_id TEXT PRIMARY KEY, session TEXT NOT NULL, runtime TEXT NOT NULL, resource TEXT NOT NULL,
        provider_url TEXT NOT NULL, chain_id INTEGER NOT NULL, vault TEXT NOT NULL, service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL, amount_raw TEXT NOT NULL, payee TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('quoted','pending','reverted')),
        calldata_hash TEXT, nonce INTEGER, gas TEXT, fee_per_gas TEXT, tx_hash TEXT UNIQUE, sign_block TEXT,
        reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO payment_journal VALUES ('0xr','0xs','t','/r','p',1,'0xv','0xid',1,'100','0xp','pending',
        NULL,5,NULL,NULL,'0xh','10',NULL,1,1);`);
    const j = new PaymentJournal(db);
    expect(j.get("0xr")).toMatchObject({ state: "pending", txHash: "0xh", nonce: 5, attempt: 1 });
    expect(j.attempts("0xr")).toHaveLength(1);
    expect(j.transition("0xr", ["pending"], "retry_ready")).toBe(true); // widened CHECK
  });
});
