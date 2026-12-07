/** Option B on the cloud runtime adapters (node:sqlite -> Durable Object SQLite shim). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditStore, persistentSignatureFuse } from "@proofmeter/mcp-server";
import { AEVUM_TESTNET } from "@proofmeter/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { createHostedPayments } from "../src/remote-mcp/payments.js";

const session = privateKeyToAccount(generatePrivateKey()).address;

describe("persistent signature fuse on Durable Object SQLite", () => {
  it("counts across a restart (a new store on the same database) and never exceeds the limit", () => {
    const path = "/proofmeter/hosted/fuse-test.sqlite";
    const a = persistentSignatureFuse(new AuditStore(path).db, session, 2);
    expect(a.consume()).toBe(true);
    // restart: a new store and fuse on the same virtual database
    const b = persistentSignatureFuse(new AuditStore(path).db, session, 2);
    expect(b.used()).toBe(1);
    expect(b.consume()).toBe(true);
    expect(b.consume()).toBe(false);
    expect(persistentSignatureFuse(new AuditStore(path).db, session, 2).consume()).toBe(false);
    // another session has its own count
    const other = privateKeyToAccount(generatePrivateKey()).address;
    expect(persistentSignatureFuse(new AuditStore(path).db, other, 1).consume()).toBe(true);
  });
  it("rejects a non-positive limit", () => {
    expect(() =>
      persistentSignatureFuse(new AuditStore("/proofmeter/hosted/f2.sqlite").db, session, 0),
    ).toThrow();
  });
});

describe("hosted payments on Aevum always use the H2 boundary", () => {
  it("refuses to build a hosted agent for chain 44005 without a boundary RPC", async () => {
    const vault = privateKeyToAccount(generatePrivateKey()).address;
    const owner = privateKeyToAccount(generatePrivateKey()).address;
    const p = createHostedPayments({
      registry: { hostedKeyFor: () => ({ sessionAddress: session }) } as never,
      keys: { open: async () => generatePrivateKey() },
      client: { readContract: async () => owner } as never,
      providerUrl: "https://backend.test",
      fetchImpl: fetch,
      policy: { maxAmountRaw: 1n, maxFeeWei: 1n, maxSignatures: 1, liveSigningEnabledFor: 44005 },
      dbDir: mkdtempSync(join(tmpdir(), "pm-hosted-do-")),
    });
    const err = await p
      .agentFor({ vault, owner, session, cfg: { ...AEVUM_TESTNET, vault } })
      .then(() => undefined)
      .catch((e: { code?: string }) => e.code);
    expect(err).toBe("temporarily_unavailable");
  });
});

describe("payment journal on Durable Object SQLite (found by the workerd run)", () => {
  it("runs its transactions through transactionSync (explicit BEGIN/SAVEPOINT are refused there)", async () => {
    const { PaymentJournal } = await import("@proofmeter/mcp-server");
    const store = new AuditStore("/proofmeter/hosted/journal-do.sqlite");
    const j = new PaymentJournal(store.db);
    // a top-level and a nested transaction, as the agent does
    expect(j.tx(() => j.tx(() => 7))).toBe(7);
    // a failing nested transaction rolls back only its own writes
    store.db.exec("CREATE TABLE IF NOT EXISTS t (v INTEGER)");
    j.tx(() => {
      store.db.prepare("INSERT INTO t (v) VALUES (1)").run();
      expect(() =>
        j.tx(() => {
          store.db.prepare("INSERT INTO t (v) VALUES (2)").run();
          throw new Error("inner");
        }),
      ).toThrow("inner");
    });
    expect(store.db.prepare("SELECT v FROM t ORDER BY v").all()).toEqual([{ v: 1 }]);
  });
});
