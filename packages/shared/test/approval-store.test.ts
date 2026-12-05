import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { intentHash, intentViewIsConsistent, type QuoteBinding, quoteHash } from "../src/approval.js";
import { ApprovalError, ApprovalStore } from "../src/node/approval-store.js";

const dir = mkdtempSync(join(tmpdir(), "pm-approval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const VAULT = "0x1B4e000000000000000000000000000000000001";
const SESSION = "0xEbE5000000000000000000000000000000000002";
const rid = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const quote = (n: number, over: Partial<QuoteBinding> = {}) => ({
  chainId: 44005,
  token: "0x00000000000000000000000000000000000000aa" as const,
  vault: VAULT as `0x${string}`,
  serviceId: `0x${"11".repeat(32)}` as const,
  serviceVersion: 1,
  amountRaw: "10000",
  payee: "0x00000000000000000000000000000000000000bb" as const,
  requestId: rid(n),
  resource: "/v1/market-data/ETH",
  issuedAt: "2026-12-05T00:00:00.000Z",
  session: SESSION as `0x${string}`,
  ...over,
});

let t = 1_000_000;
const now = () => t;
let n = 0;
let path: string;
let store: ApprovalStore;
beforeEach(() => {
  t = 1_000_000;
  path = join(dir, `a-${++n}.sqlite`);
  store = new ApprovalStore(path, { now });
});
const OWNER = "https://x.auth0.com/|auth0|owner";
const approve = (id: string, h: string) =>
  store.decide(id, { vault: VAULT as `0x${string}`, decidedBy: OWNER, expectedHash: h, approve: true });
const code = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof ApprovalError ? e.code : String(e);
  }
};

describe("canonical binding", () => {
  it("every payment-critical field changes the hash", () => {
    const base = quote(1);
    const qh = quoteHash(base);
    const ih = (o: Partial<ReturnType<typeof quote>> = {}, expiresAt = 5) => {
      const f = { ...base, ...o };
      return intentHash({ ...f, quoteHash: quoteHash(f), expiresAt });
    };
    const h0 = ih();
    expect(intentHash({ ...base, quoteHash: qh, expiresAt: 5 })).toBe(h0);
    for (const o of [
      { amountRaw: "10001" },
      { payee: "0x00000000000000000000000000000000000000bc" as const },
      { requestId: rid(2) },
      { chainId: 1 },
      { token: "0x00000000000000000000000000000000000000ab" as const },
      { vault: "0x1B4e000000000000000000000000000000000009" as const },
      { session: "0xEbE5000000000000000000000000000000000009" as const },
      { serviceId: `0x${"22".repeat(32)}` as const },
      { serviceVersion: 2 },
      { resource: "/v1/market-data/BTC" },
      { issuedAt: "2026-12-05T00:00:01.000Z" },
    ])
      expect(ih(o), JSON.stringify(o)).not.toBe(h0);
    expect(ih({}, 6)).not.toBe(h0); // expiration
  });
});

describe("ApprovalStore", () => {
  it("creates awaiting_approval intents server-side, idempotently per identical quote", () => {
    const a = store.createForQuote(quote(1));
    expect(a.status).toBe("awaiting_approval");
    expect(a.expiresAt).toBe(t + 900);
    expect(intentViewIsConsistent(a)).toBe(true);
    expect(store.createForQuote(quote(1)).intentId).toBe(a.intentId);
    expect(code(() => store.createForQuote(quote(1, { amountRaw: "1" })))).toBe("intent_conflict");
  });

  it("approve -> consume exactly once; second consume refused", () => {
    const a = store.createForQuote(quote(1));
    expect(code(() => store.consume(a.requestId, a.intentHash))).toBe("intent_not_approved");
    expect(approve(a.intentId, a.intentHash).status).toBe("approved");
    expect(store.consume(a.requestId, a.intentHash).status).toBe("consumed");
    expect(code(() => store.consume(a.requestId, a.intentHash))).toBe("intent_already_consumed");
  });

  it("approval must name the exact displayed intent; consume must present the same hash", () => {
    const a = store.createForQuote(quote(1));
    const b = store.createForQuote(quote(2));
    expect(code(() => approve(a.intentId, b.intentHash))).toBe("intent_hash_mismatch");
    approve(a.intentId, a.intentHash);
    expect(code(() => store.consume(a.requestId, b.intentHash))).toBe("intent_hash_mismatch");
    expect(code(() => store.consume(b.requestId, a.intentHash))).toBe("intent_hash_mismatch");
  });

  it("another vault cannot decide the intent", () => {
    const a = store.createForQuote(quote(1));
    expect(
      code(() =>
        store.decide(a.intentId, {
          vault: "0x1B4e000000000000000000000000000000000009",
          decidedBy: OWNER,
          expectedHash: a.intentHash,
          approve: true,
        }),
      ),
    ).toBe("intent_not_found");
  });

  it("rejected intents can never be approved or consumed", () => {
    const a = store.createForQuote(quote(1));
    store.decide(a.intentId, {
      vault: VAULT as `0x${string}`,
      decidedBy: OWNER,
      expectedHash: a.intentHash,
      approve: false,
    });
    expect(code(() => approve(a.intentId, a.intentHash))).toBe("intent_already_decided");
    expect(code(() => store.consume(a.requestId, a.intentHash))).toBe("intent_rejected");
  });

  it("expired intents and expired approvals are refused", () => {
    const a = store.createForQuote(quote(1));
    const b = store.createForQuote(quote(2));
    approve(b.intentId, b.intentHash);
    t += 900;
    expect(code(() => approve(a.intentId, a.intentHash))).toBe("intent_expired");
    expect(code(() => store.consume(b.requestId, b.intentHash))).toBe("intent_expired");
    expect(store.byId(a.intentId)?.status).toBe("expired");
  });

  it("a tampered row fails integrity and cannot be consumed", () => {
    const a = store.createForQuote(quote(1));
    approve(a.intentId, a.intentHash);
    store.db.prepare("UPDATE payment_intents SET amount_raw = '99999' WHERE intent_id = ?").run(a.intentId);
    expect(code(() => store.consume(a.requestId, a.intentHash))).toBe("intent_integrity");
  });

  it("state survives a restart (close and reopen the same file)", () => {
    const a = store.createForQuote(quote(1));
    const b = store.createForQuote(quote(2));
    approve(a.intentId, a.intentHash);
    store.close();
    store = new ApprovalStore(path, { now });
    expect(store.byId(a.intentId)?.status).toBe("approved");
    expect(store.byId(b.intentId)?.status).toBe("awaiting_approval");
    expect(store.consume(a.requestId, a.intentHash).status).toBe("consumed");
    store.close();
    store = new ApprovalStore(path, { now });
    expect(store.byRequestId(a.requestId)?.status).toBe("consumed");
  });
});

describe("concurrent double-consume (separate threads, separate connections, same file)", () => {
  const bundle = join(dir, "store.mjs");
  buildSync({
    entryPoints: [join(import.meta.dirname, "../src/node/approval-store.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: bundle,
    logLevel: "silent",
  });
  const worker = join(dir, "worker.mjs");
  writeFileSync(
    worker,
    `import { workerData, parentPort } from "node:worker_threads";
     const { ApprovalStore } = await import(workerData.bundle);
     const s = new ApprovalStore(workerData.path);
     const flag = new Int32Array(workerData.sab);
     Atomics.wait(flag, 0, 0); // all threads released at once
     try { s.consume(workerData.requestId, workerData.hash); parentPort.postMessage("ok"); }
     catch (e) { parentPort.postMessage(e.code ?? String(e)); }
     finally { s.close(); }`,
  );

  it("exactly one of 16 concurrent consumers succeeds", async () => {
    const live = new ApprovalStore(path); // real clock: the intent must not be expired for the workers
    const a = live.createForQuote(quote(7));
    live.decide(a.intentId, {
      vault: VAULT as `0x${string}`,
      decidedBy: OWNER,
      expectedHash: a.intentHash,
      approve: true,
    });
    live.close();
    const sab = new SharedArrayBuffer(4);
    const results = Array.from(
      { length: 16 },
      () =>
        new Promise<string>((resolve, reject) => {
          const w = new Worker(worker, {
            workerData: { bundle, path, requestId: a.requestId, hash: a.intentHash, sab },
          });
          w.once("message", resolve);
          w.once("error", reject);
        }),
    );
    await new Promise((r) => setTimeout(r, 300)); // let every thread reach Atomics.wait
    const flag = new Int32Array(sab);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    const out = await Promise.all(results);
    expect(out.filter((x) => x === "ok")).toHaveLength(1);
    expect(out.filter((x) => x !== "ok").every((x) => x === "intent_already_consumed")).toBe(true);
    const after = new ApprovalStore(path);
    expect(after.byRequestId(a.requestId)?.status).toBe("consumed");
    after.close();
  });
});
