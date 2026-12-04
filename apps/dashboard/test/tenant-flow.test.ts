// D1, D3, D4 — Owner transaction flow against a fake EIP-1193 wallet that records every call.
import { encodeAbiParameters, type Hex, numberToHex, pad } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { revokeWithInjectedWallet } from "../src/revoke.js";
import {
  acknowledgeNotSent,
  assertOwnerContext,
  browserKV,
  DuplicateSubmissionError,
  type KV,
  MemoryKV,
  type PolicyChainView,
  ProgressStorageError,
  ProgressStore,
  policyDoneOnChain,
  policyStatus,
  resolveStep,
  submitStep,
  validateSessionAddress,
  WalletMismatchError,
} from "../src/tenant/flow.js";
import { policyTxs } from "../src/tenant/onboarding.js";

const OWNER = "0x2C58AfB04FD526618F06006C39EE5923b546C716";
const OTHER = "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA";
const VAULT = "0x4444444444444444444444444444444444444444";
const TOKEN = "0x3333333333333333333333333333333333333333";
const SESSION: `0x${string}` = "0x7777777777777777777777777777777777777777";
const CHAIN = 44005;
/** Test double standing in for durable browser storage. */
const durableKV = () => new MemoryKV({ simulateDurable: true });
const ctx = { owner: OWNER, chainId: CHAIN } as const;

type Outcome = "confirm" | "revert" | "pending" | "vanish";
class FakeWallet {
  calls: string[] = [];
  sent: Record<string, string>[] = [];
  receipts = new Map<string, { status: string }>();
  mempool = new Set<string>();
  chainHex = numberToHex(CHAIN);
  outcome: Outcome = "confirm";
  sendError?: { code: number; message: string };
  /** Account returned by the n-th eth_accounts call (simulates a switch at a precise moment). */
  accountsSequence?: string[];
  constructor(public account: string | undefined = OWNER) {}
  async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
    this.calls.push(method);
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts": {
        const a = this.accountsSequence?.length ? this.accountsSequence.shift() : this.account;
        return a ? [a] : [];
      }
      case "eth_chainId":
        return this.chainHex;
      case "eth_sendTransaction": {
        if (this.sendError) throw this.sendError;
        const h = pad(numberToHex(this.sent.length + 1), { size: 32 });
        this.sent.push(params?.[0] as Record<string, string>);
        if (this.outcome === "confirm") this.receipts.set(h, { status: "0x1" });
        if (this.outcome === "revert") this.receipts.set(h, { status: "0x0" });
        if (this.outcome === "pending") this.mempool.add(h);
        return h;
      }
      case "eth_getTransactionReceipt":
        return this.receipts.get(params?.[0] as string) ?? null;
      case "eth_getTransactionByHash":
        return this.mempool.has(params?.[0] as string) ? { hash: params?.[0] } : null;
      case "eth_call": // PolicyVault.owner()
        return encodeAbiParameters([{ type: "address" }], [OWNER]);
      default:
        throw new Error(`unexpected wallet method ${method}`);
    }
  }
  get sendCount() {
    return this.calls.filter((c) => c === "eth_sendTransaction").length;
  }
}

const plan = (session = SESSION) =>
  policyTxs({
    token: TOKEN,
    vault: VAULT,
    owner: OWNER,
    session: session as `0x${string}`,
    serviceId: `0x${"ab".repeat(32)}` as Hex,
    depositRaw: 100_000n,
    ownerCapRaw: 100_000n,
    velocityCapRaw: 30_000n,
    halfLifeSec: 120n,
    perTxRaw: 10_000n,
    sessionCapRaw: 50_000n,
    expiry: 2_000_000_000,
  });
const approve = () => plan()[0] as ReturnType<typeof plan>[number];
const deposit = () => plan()[1] as ReturnType<typeof plan>[number];
const store = (kv: MemoryKV, vault: string = VAULT) =>
  new ProgressStore(kv, { chainId: CHAIN, owner: OWNER, vault: vault as `0x${string}` });
const send = (eth: FakeWallet, kv: MemoryKV, tx = approve(), allowRetry = false) =>
  submitStep({ eth, ctx, store: store(kv), tx, legacy: true, allowRetry, pollMs: 1, timeoutMs: 20 });

// ------------------------------------------------------------------ D1
describe("D1 session address is validated before any transaction exists", () => {
  it("accepts an independent session and plans the five transactions", () => {
    const c = validateSessionAddress(SESSION, { owner: OWNER, vault: VAULT });
    expect(c).toEqual({ ok: true, address: SESSION });
    expect(plan(SESSION)).toHaveLength(5);
  });

  it("rejects the Owner address, the zero address, the vault and garbage — with an explicit error", () => {
    for (const bad of [
      OWNER,
      OWNER.toLowerCase(),
      "0x0000000000000000000000000000000000000000",
      VAULT,
      "0x12",
      "",
    ]) {
      const c = validateSessionAddress(bad, { owner: OWNER, vault: VAULT });
      expect(c.ok).toBe(false);
      expect((c as { error: string }).error.length).toBeGreaterThan(10);
    }
    expect(() => plan(OWNER)).toThrow(/Owner wallet/); // defence in depth: the planner refuses too
  });

  it("an invalid session never reaches the wallet", async () => {
    const eth = new FakeWallet();
    const c = validateSessionAddress(OWNER, { owner: OWNER, vault: VAULT });
    expect(c.ok).toBe(false);
    let planned: unknown;
    try {
      planned = plan(OWNER);
    } catch {
      /* refused */
    }
    expect(planned).toBeUndefined();
    expect(eth.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ D4
describe("D4 Owner wallet and chain are hard requirements", () => {
  it("the registered Owner on the right chain can send", async () => {
    const eth = new FakeWallet();
    const kv = durableKV();
    const r = await send(eth, kv);
    expect(r.state).toBe("confirmed");
    expect(eth.sendCount).toBe(1);
    expect(eth.sent[0]?.from).toBe(OWNER);
  });

  it("a wrong account is refused and nothing is sent or recorded", async () => {
    const eth = new FakeWallet(OTHER);
    const kv = durableKV();
    await expect(send(eth, kv)).rejects.toMatchObject({ code: "wrong_account" });
    expect(eth.sendCount).toBe(0);
    expect(store(kv).get("approve")).toBeUndefined();
  });

  it("an account switched after page load is detected from the wallet, not cached state", async () => {
    const eth = new FakeWallet(OWNER);
    await expect(assertOwnerContext(eth, ctx)).resolves.toBe(OWNER); // what the UI saw on load
    eth.account = OTHER; // the user switches accounts in the wallet
    await expect(send(eth, durableKV())).rejects.toBeInstanceOf(WalletMismatchError);
    expect(eth.sendCount).toBe(0);
  });

  it("a wrong chain is refused", async () => {
    const eth = new FakeWallet();
    eth.chainHex = numberToHex(1);
    await expect(send(eth, durableKV())).rejects.toMatchObject({ code: "wrong_chain" });
    expect(eth.sendCount).toBe(0);
  });

  it("an account change between confirmation and the wallet call is caught by the last re-check", async () => {
    const eth = new FakeWallet();
    eth.accountsSequence = [OWNER, OTHER]; // passes the first check, then the wallet switches
    const kv = durableKV();
    await expect(send(eth, kv)).rejects.toMatchObject({ code: "wrong_account" });
    expect(eth.sendCount).toBe(0);
    expect(store(kv).get("approve")).toBeUndefined(); // nothing was sent: no stale in-flight record
    const iSend = eth.calls.lastIndexOf("eth_accounts");
    expect(iSend).toBeGreaterThan(0);
  });

  it("revokeSession: an account change while the confirmation dialog is open sends nothing", async () => {
    const eth = new FakeWallet();
    (globalThis as { window?: unknown }).window = { ethereum: eth };
    await expect(
      revokeWithInjectedWallet({
        vault: VAULT,
        session: SESSION,
        sessionLabel: "Codex",
        expectedChainId: CHAIN,
        confirm: () => {
          eth.account = OTHER;
          return true;
        },
      }),
    ).rejects.toThrow(/changed during confirmation/);
    expect(eth.sendCount).toBe(0);
  });

  it("revokeSession: a wrong account is refused before the dialog", async () => {
    const eth = new FakeWallet(OTHER);
    (globalThis as { window?: unknown }).window = { ethereum: eth };
    let asked = false;
    await expect(
      revokeWithInjectedWallet({
        vault: VAULT,
        session: SESSION,
        sessionLabel: "Codex",
        expectedChainId: CHAIN,
        confirm: () => {
          asked = true;
          return true;
        },
      }),
    ).rejects.toThrow(/not PolicyVault.owner/);
    expect(asked).toBe(false);
    expect(eth.sendCount).toBe(0);
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });
});

// ------------------------------------------------------------------ D3
describe("D3 durable progress: a reload never repeats a transaction", () => {
  it("reload before submission: the step is simply ready", async () => {
    const kv = durableKV();
    expect(await resolveStep(new FakeWallet(), store(kv), "approve")).toEqual({ kind: "ready" });
  });

  it("the hash is recorded immediately after the wallet returns it", async () => {
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const kv = durableKV();
    const r = await send(eth, kv);
    expect(r.state).toBe("pending");
    expect(store(kv).get("approve")).toMatchObject({ status: "submitted", txHash: r.txHash });
  });

  it("reload while pending: duplicate submission is blocked", async () => {
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const kv = durableKV();
    await send(eth, kv);
    // "reload": fresh store object over the same storage
    expect((await resolveStep(eth, store(kv), "approve")).kind).toBe("pending");
    await expect(send(eth, kv)).rejects.toBeInstanceOf(DuplicateSubmissionError);
    expect(eth.sendCount).toBe(1);
  });

  it("reload after confirmation: the step is done and is never sent again", async () => {
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const kv = durableKV();
    const { txHash } = await send(eth, kv);
    eth.receipts.set(txHash, { status: "0x1" }); // mined while the page was closed
    expect(await resolveStep(eth, store(kv), "approve")).toEqual({ kind: "done", txHash });
    expect(store(kv).get("approve")?.status).toBe("confirmed");
    await expect(send(eth, kv)).rejects.toBeInstanceOf(DuplicateSubmissionError);
    expect(eth.sendCount).toBe(1);
  });

  it("reload after revert: only an explicit retry sends again", async () => {
    const eth = new FakeWallet();
    eth.outcome = "revert";
    const kv = durableKV();
    expect((await send(eth, kv)).state).toBe("reverted");
    expect((await resolveStep(eth, store(kv), "approve")).kind).toBe("retry");
    await expect(send(eth, kv)).rejects.toBeInstanceOf(DuplicateSubmissionError);
    eth.outcome = "confirm";
    expect((await send(eth, kv, approve(), true)).state).toBe("confirmed");
    expect(eth.sendCount).toBe(2);
  });

  it("wallet opened but no hash recorded (crash): unknown until the Owner confirms nothing was sent", async () => {
    const kv = durableKV();
    store(kv).set("approve", "submitting");
    const eth = new FakeWallet();
    expect((await resolveStep(eth, store(kv), "approve")).kind).toBe("unknown");
    await expect(send(eth, kv)).rejects.toBeInstanceOf(DuplicateSubmissionError);
    expect(eth.sendCount).toBe(0);
    acknowledgeNotSent(store(kv), "approve");
    expect((await send(eth, kv)).state).toBe("confirmed");
  });

  it("a recorded hash the node does not know is unknown, not a licence to resend", async () => {
    const eth = new FakeWallet();
    eth.outcome = "vanish";
    const kv = durableKV();
    await send(eth, kv);
    expect((await resolveStep(eth, store(kv), "approve")).kind).toBe("unknown");
    await expect(send(eth, kv)).rejects.toBeInstanceOf(DuplicateSubmissionError);
  });

  it("a wallet rejection (4001) sends nothing and leaves the step ready", async () => {
    const eth = new FakeWallet();
    eth.sendError = { code: 4001, message: "User rejected the request." };
    const kv = durableKV();
    await expect(send(eth, kv)).rejects.toMatchObject({ code: 4001 });
    expect(store(kv).get("approve")).toBeUndefined();
  });

  it("chain state is authoritative: approve and deposit already done on chain are never offered again", async () => {
    // e.g. storage cleared, or another browser: no local record at all
    const view: PolicyChainView = {
      allowance: async () => 0n,
      vaultTokenBalance: async () => 100_000n,
      ownerCap: async () => 0n,
      velocity: async () => ({ cap: 0n, halfLife: 0n }),
      session: async () => ({ generation: 0n, revoked: false }),
    };
    const targets = {
      session: SESSION,
      depositRaw: 100_000n,
      ownerCapRaw: 100_000n,
      velocityCapRaw: 30_000n,
      halfLifeSec: 120n,
    };
    const done = await policyDoneOnChain(view, targets);
    expect([...done].sort()).toEqual(["approve", "deposit"]);
    const st = await policyStatus(new FakeWallet(), store(durableKV()), plan(), done);
    expect(st.next?.tx.id).toBe("ownerCap");
  });

  it("an allowance already on chain skips approve but still offers deposit (no duplicate approve)", async () => {
    const view: PolicyChainView = {
      allowance: async () => 100_000n,
      vaultTokenBalance: async () => 0n,
      ownerCap: async () => 0n,
      velocity: async () => ({ cap: 0n, halfLife: 0n }),
      session: async () => ({ generation: 0n, revoked: false }),
    };
    const done = await policyDoneOnChain(view, {
      session: SESSION,
      depositRaw: 100_000n,
      ownerCapRaw: 1n,
      velocityCapRaw: 1n,
      halfLifeSec: 1n,
    });
    const st = await policyStatus(new FakeWallet(), store(durableKV()), plan(), done);
    expect(st.next?.tx.id).toBe("deposit");
  });

  it("a pending earlier step blocks every later step", async () => {
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const kv = durableKV();
    await send(eth, kv, deposit());
    const st = await policyStatus(eth, store(kv), plan(), new Set(["approve"]));
    expect(st.blockedBy?.tx.id).toBe("deposit");
    expect(st.next).toBeUndefined();
  });

  it("stores only public metadata, scoped by chain, Owner and vault", async () => {
    const eth = new FakeWallet();
    const kv = durableKV();
    await send(eth, kv);
    const [[key, raw]] = [...kv.m.entries()] as [[string, string]];
    expect(key).toBe(`proofmeter.onboarding.v1:${CHAIN}:${OWNER.toLowerCase()}:${VAULT.toLowerCase()}`);
    const j = JSON.parse(raw);
    expect(Object.keys(j).sort()).toEqual(["chainId", "owner", "steps", "v", "vault"]);
    for (const r of Object.values(j.steps) as object[])
      for (const k of Object.keys(r)) expect(["status", "txHash", "updatedAt"]).toContain(k);
    expect(raw).not.toMatch(/key|seed|mnemonic|token|password|bearer/i);
    // another vault or Owner has its own record
    expect(store(kv, "0x5555555555555555555555555555555555555555").get("approve")).toBeUndefined();
  });

  it("a confirmed createSession for an earlier (revoked) session does not mark a NEW session as done", async () => {
    const eth = new FakeWallet();
    const kv = durableKV();
    const old = "0x8888888888888888888888888888888888888888";
    const oldTx = plan(old)[4] as ReturnType<typeof plan>[number];
    await send(eth, kv, oldTx);
    expect(store(kv).get(oldTx.id)?.status).toBe("confirmed");
    const done = new Set(["approve", "deposit", "ownerCap", "velocity"]);
    const st = await policyStatus(eth, store(kv), plan(SESSION), done);
    expect(st.next?.tx.id).toBe(`createSession:${SESSION}`);
    expect(st.steps[4]?.action.kind).toBe("ready");
  });

  it("a refused session that was revoked on chain is reported, not recreated", async () => {
    const view: PolicyChainView = {
      allowance: async () => 0n,
      vaultTokenBalance: async () => 0n,
      ownerCap: async () => 0n,
      velocity: async () => ({ cap: 0n, halfLife: 0n }),
      session: async () => ({ generation: 1n, revoked: true }),
    };
    await expect(
      policyDoneOnChain(view, {
        session: SESSION,
        depositRaw: 1n,
        ownerCapRaw: 1n,
        velocityCapRaw: 1n,
        halfLifeSec: 1n,
      }),
    ).rejects.toThrow(/already used and revoked/);
  });
});

// ------------------------------------------------------------------ D3 fail-closed storage
/** A Map-backed stand-in for window.localStorage whose failures can be scripted. */
class FakeStorage {
  readonly m = new Map<string, string>();
  failWrite?: (key: string, nth: number) => Error | undefined;
  dropWrites = false;
  failRead = false;
  private writes = 0;
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    if (this.failRead && !k.includes("probe")) throw new Error("SecurityError: storage read blocked");
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    if (!k.includes("probe")) {
      this.writes++;
      const e = this.failWrite?.(k, this.writes);
      if (e) throw e;
      if (this.dropWrites) return;
    }
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}
const kvOver = (fs: FakeStorage) => {
  const c = browserKV(() => fs as unknown as Storage);
  if (!c.ok) throw new Error(c.reason);
  return c.kv;
};
const sendWith = (eth: FakeWallet, kv: KV) =>
  submitStep({
    eth,
    ctx,
    store: new ProgressStore(kv, { chainId: CHAIN, owner: OWNER, vault: VAULT }),
    tx: approve(),
    legacy: true,
    pollMs: 1,
    timeoutMs: 20,
  });

describe("D3 durable storage is required (fail closed)", () => {
  it("localStorage available: durable storage, progress persisted across a reload", async () => {
    const fs = new FakeStorage();
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const r = await sendWith(eth, kvOver(fs));
    // reload = a fresh browserKV over the same browser storage
    const again = new ProgressStore(kvOver(fs), { chainId: CHAIN, owner: OWNER, vault: VAULT });
    expect(again.durable).toBe(true);
    expect(again.get("approve")).toMatchObject({ status: "submitted", txHash: r.txHash });
  });

  it("localStorage unavailable: an explicit refusal, never an in-memory fallback", () => {
    const blocked = browserKV(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    expect(blocked.ok).toBe(false);
    expect((blocked as { reason: string }).reason).toMatch(/transactions are disabled/);
    const dropping = new FakeStorage();
    dropping.setItem = () => {}; // accepts writes but keeps nothing (even the probe)
    expect(browserKV(() => dropping as unknown as Storage).ok).toBe(false);
  });

  it("non-durable storage refuses Owner transactions before the wallet is touched", async () => {
    const eth = new FakeWallet();
    await expect(sendWith(eth, new MemoryKV())).rejects.toBeInstanceOf(ProgressStorageError);
    expect(eth.calls).toEqual([]);
  });

  it("a write that throws before the wallet opens sends nothing", async () => {
    const fs = new FakeStorage();
    const kv = kvOver(fs);
    fs.failWrite = () => new DOMException("quota", "QuotaExceededError");
    const eth = new FakeWallet();
    await expect(sendWith(eth, kv)).rejects.toBeInstanceOf(ProgressStorageError);
    expect(eth.sendCount).toBe(0);
  });

  it("a write that silently fails to persist is detected (read-back) and nothing is sent", async () => {
    const fs = new FakeStorage();
    const kv = kvOver(fs);
    fs.dropWrites = true;
    const eth = new FakeWallet();
    await expect(sendWith(eth, kv)).rejects.toBeInstanceOf(ProgressStorageError);
    expect(eth.sendCount).toBe(0);
  });

  it("a write failing AFTER the wallet sent: the hash is surfaced and a reload never re-sends", async () => {
    const fs = new FakeStorage();
    const kv = kvOver(fs);
    fs.failWrite = (_k, nth) => (nth === 2 ? new DOMException("quota", "QuotaExceededError") : undefined);
    const eth = new FakeWallet();
    eth.outcome = "pending";
    const err = (await sendWith(eth, kv).catch((e) => e)) as ProgressStorageError;
    expect(err).toBeInstanceOf(ProgressStorageError);
    expect(err.sentTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(eth.sendCount).toBe(1);
    // reload: the record still says "submitting" (no hash): unknown, blocked
    fs.failWrite = undefined;
    const reloaded = kvOver(fs);
    expect(
      (
        await resolveStep(
          eth,
          new ProgressStore(reloaded, { chainId: CHAIN, owner: OWNER, vault: VAULT }),
          "approve",
        )
      ).kind,
    ).toBe("unknown");
    await expect(sendWith(eth, reloaded)).rejects.toBeInstanceOf(DuplicateSubmissionError);
    expect(eth.sendCount).toBe(1);
  });

  it("unreadable storage is an error, never 'nothing sent'", async () => {
    const fs = new FakeStorage();
    const kv = kvOver(fs);
    const eth = new FakeWallet();
    eth.outcome = "pending";
    await sendWith(eth, kv);
    fs.failRead = true;
    // the read itself must fail: an unreadable record is never treated as "nothing sent"
    const s = new ProgressStore(kv, { chainId: CHAIN, owner: OWNER, vault: VAULT });
    expect(() => s.get("approve")).toThrow(ProgressStorageError);
    await expect(resolveStep(eth, s, "approve")).rejects.toBeInstanceOf(ProgressStorageError);
    await expect(sendWith(eth, kv)).rejects.toBeInstanceOf(ProgressStorageError);
    expect(eth.sendCount).toBe(1);
  });

  it("a corrupt record blocks sending until the Owner resets it after checking the wallet", async () => {
    const fs = new FakeStorage();
    const kv = kvOver(fs);
    const store1 = new ProgressStore(kv, { chainId: CHAIN, owner: OWNER, vault: VAULT });
    fs.m.set(
      store1.key,
      JSON.stringify({ v: 1, steps: { approve: { status: "submitted", txHash: "0xnothex" } } }),
    );
    const eth = new FakeWallet();
    await expect(sendWith(eth, kv)).rejects.toBeInstanceOf(ProgressStorageError);
    expect(eth.sendCount).toBe(0);
    store1.reset();
    expect((await sendWith(eth, kv)).state).toBe("confirmed");
  });

  it("reload with a pending and with an unknown transaction over real-wrapper storage: no duplicate", async () => {
    const fs = new FakeStorage();
    const eth = new FakeWallet();
    eth.outcome = "pending";
    await sendWith(eth, kvOver(fs));
    await expect(sendWith(eth, kvOver(fs))).rejects.toBeInstanceOf(DuplicateSubmissionError); // pending
    const s = new ProgressStore(kvOver(fs), { chainId: CHAIN, owner: OWNER, vault: VAULT });
    s.set("deposit", "submitting"); // wallet opened, crashed before the hash
    expect((await resolveStep(eth, s, "deposit")).kind).toBe("unknown");
    await expect(
      submitStep({ eth, ctx, store: s, tx: deposit(), legacy: true, pollMs: 1, timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(DuplicateSubmissionError);
    expect(eth.sendCount).toBe(1);
  });
});
