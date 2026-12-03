/**
 * Persistent deployment finality status: mirrors T5 (deploy block ≤ min(finalized|safe, head − 11)), never
 * registers on confirmations alone, treats RPC errors as temporary, survives reloads, and never sends a tx.
 */
import type { Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  DeploymentWatcher,
  FINALITY_CONFIRMATIONS,
  FINALITY_DELAYED_AFTER_SEC,
  isUnsupportedBlockTagError,
  nextPollMs,
  readDeploymentProgress,
  type WatcherView,
} from "../src/tenant/finality.js";

// the real Aevum deployment this UX was built for
const TX = "0x558504f33142128b910c2dd8aa6d7760fce4fae59a8ff4888f6e09289de38783" as Hex;
const CONTRACT = "0x1B4ecd08476f2CD15Fea2686255556C35e47D249";
const DEPLOY = 4_736_163n;
const NOW = 1_796_266_626_000; // ms

const hex = (n: bigint | number) => `0x${n.toString(16)}`;

interface Chain {
  head: bigint;
  finalized?: bigint | TagFailure;
  safe?: bigint | TagFailure;
  finalizedTs?: number;
  receipt?: "none" | "ok" | "reverted";
  down?: boolean;
}

/** RPC answers for a block tag. Only "unsupported" is an explicit unsupported-tag error. */
type TagFailure =
  | "unsupported"
  | "invalid_params"
  | "method_not_found"
  | "not_found"
  | "null"
  | "malformed"
  | "timeout"
  | "http429"
  | "http503";
function tagError(tag: string, f: TagFailure): Error | undefined {
  const rpc = (code: number, message: string) => Object.assign(new Error(message), { code });
  const http = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { name: "HttpRequestError", status });
  switch (f) {
    case "unsupported":
      return rpc(-32602, `block tag ${tag} is not supported`);
    case "invalid_params":
      return rpc(-32602, "invalid params");
    case "method_not_found":
      return rpc(-32601, "the method eth_getBlockByNumber does not exist/is not available");
    case "not_found":
      return rpc(-32000, `${tag} block not found`);
    case "timeout":
      return Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" });
    case "http429":
      return http(429);
    case "http503":
      return http(503);
    default:
      return undefined; // "null" / "malformed": an answer, not an error
  }
}

function fakeEth(c: Chain) {
  const calls: string[] = [];
  const eth = {
    request: vi.fn(async ({ method, params }: { method: string; params?: unknown[] }) => {
      calls.push(method);
      if (c.down) throw new Error("fetch failed");
      if (method === "eth_sendTransaction" || method === "eth_sendRawTransaction")
        throw new Error("MUST NOT SEND");
      if (method === "eth_blockNumber") return hex(c.head);
      if (method === "eth_getTransactionReceipt") {
        const r = c.receipt ?? "ok";
        if (r === "none") return null;
        return { status: r === "ok" ? "0x1" : "0x0", blockNumber: hex(DEPLOY), contractAddress: CONTRACT };
      }
      if (method === "eth_getBlockByNumber") {
        const tag = (params as [string])[0];
        const v = tag === "finalized" ? c.finalized : tag === "safe" ? c.safe : undefined;
        // an absent tag in the fixture is an explicitly unsupported tag
        const f: bigint | TagFailure = v ?? "unsupported";
        if (typeof f === "string") {
          const err = tagError(tag, f);
          if (err) throw err;
          return f === "null" ? null : { number: null, timestamp: "0x0" };
        }
        const b = f;
        return { number: hex(b), timestamp: hex(c.finalizedTs ?? Math.floor(NOW / 1000) - 60) };
      }
      throw new Error(`unexpected ${method}`);
    }),
  };
  return { eth, calls };
}

describe("readDeploymentProgress mirrors T5", () => {
  it("the observed Aevum state: confirmed deeply, finalized ~94 min old → awaiting finality, not ready", async () => {
    const { eth } = fakeEth({
      head: 4_736_676n,
      finalized: 4_731_106n,
      safe: 4_731_106n,
      finalizedTs: 1_796_260_978,
    });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.state).toBe("awaiting_finality");
    expect(p.deployBlock).toBe(DEPLOY);
    expect(p.contract).toBe(CONTRACT);
    expect(p.remaining).toBe(DEPLOY - 4_731_106n);
    expect(p.finalityTag).toBe("finalized");
    expect(p.finalityAgeSec).toBe(1_796_266_626 - 1_796_260_978);
  });

  it("finality-delayed is display only, measured on finalized age, boundary at exactly 2 hours", async () => {
    expect(FINALITY_DELAYED_AFTER_SEC).toBe(7200);
    const at = (ageSec: number) =>
      readDeploymentProgress(
        fakeEth({ head: DEPLOY + 500n, finalized: DEPLOY - 10n, finalizedTs: NOW / 1000 - ageSec }).eth,
        TX,
        NOW,
      );
    expect((await at(85 * 60)).state).toBe("awaiting_finality"); // Aevum's normal lag
    expect((await at(7199)).state).toBe("awaiting_finality");
    expect((await at(7200)).state).toBe("awaiting_finality");
    expect((await at(7201)).state).toBe("finality_delayed");
    // never affects eligibility: an old finalized block that covers the deploy block is still ready
    const old = fakeEth({ head: DEPLOY + 500n, finalized: DEPLOY, finalizedTs: NOW / 1000 - 10 * 3600 });
    expect((await readDeploymentProgress(old.eth, TX, NOW)).state).toBe("ready");
  });

  it("recent finalized block below the deploy block → awaiting finality", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 500n, finalized: DEPLOY - 10n, safe: DEPLOY - 5n });
    expect((await readDeploymentProgress(eth, TX, NOW)).state).toBe("awaiting_finality");
  });

  it("never ready on confirmations alone while a finality tag is supported", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 100_000n, finalized: DEPLOY - 1n, safe: DEPLOY - 1n });
    expect((await readDeploymentProgress(eth, TX, NOW)).state).not.toBe("ready");
  });

  it("finalized reaching the deploy block but fewer than 12 confirmations → not ready", async () => {
    const { eth } = fakeEth({ head: DEPLOY + BigInt(FINALITY_CONFIRMATIONS - 2), finalized: DEPLOY });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.state).toBe("confirmed");
    expect(p.remaining).toBe(1n);
  });

  it("ready exactly at the threshold: deploy ≤ finalized and deploy ≤ head − 11", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 11n, finalized: DEPLOY });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.state).toBe("ready");
    expect(p.remaining).toBe(0n);
  });

  it("finalized takes precedence over a more advanced safe block", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 500n, finalized: DEPLOY - 1n, safe: DEPLOY + 100n });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.finalityTag).toBe("finalized");
    expect(p.state).toBe("awaiting_finality");
  });

  it("falls back to safe when finalized is unsupported, like the server", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 50n, finalized: "unsupported", safe: DEPLOY - 1n });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.finalityTag).toBe("safe");
    expect(p.state).toBe("awaiting_finality");
  });

  it("a finalized block above head fails closed (unavailable), never proof of finality", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 20n, finalized: DEPLOY + 1_000n });
    await expect(readDeploymentProgress(eth, TX, NOW)).rejects.toThrow(/above head/);
  });

  it("explicitly unsupported finalized -> safe; both unsupported -> confirmation floor", async () => {
    const p = await readDeploymentProgress(
      fakeEth({ head: DEPLOY + 50n, finalized: "unsupported", safe: DEPLOY }).eth,
      TX,
      NOW,
    );
    expect(p).toMatchObject({ finalityTag: "safe", state: "ready" });
    const q = await readDeploymentProgress(
      fakeEth({ head: DEPLOY + 50n, finalized: "unsupported", safe: "unsupported" }).eth,
      TX,
      NOW,
    );
    expect(q.finalityTag).toBeUndefined();
    expect(q.state).toBe("ready");
  });

  it.each([
    "invalid_params",
    "method_not_found",
    "not_found",
    "null",
    "malformed",
    "timeout",
    "http429",
    "http503",
  ] as const)("finalized answer %s is unavailable: never a fallback to safe or confirmations", async (f) => {
    const { eth } = fakeEth({ head: DEPLOY + 50n, finalized: f, safe: DEPLOY });
    await expect(readDeploymentProgress(eth, TX, NOW)).rejects.toThrow();
    // with finalized unsupported, the same answers for safe are unavailable too
    const s2 = fakeEth({ head: DEPLOY + 50n, finalized: "unsupported", safe: f });
    await expect(readDeploymentProgress(s2.eth, TX, NOW)).rejects.toThrow();
  });

  it("a transient safe failure while finalized answers changes nothing (safe is display-only)", async () => {
    const { eth } = fakeEth({ head: DEPLOY + 50n, finalized: DEPLOY, safe: "timeout" });
    const p = await readDeploymentProgress(eth, TX, NOW);
    expect(p.state).toBe("ready");
    expect(p.safe).toBeUndefined();
  });

  it("nested errors: any HTTP status anywhere refuses; only the innermost JSON-RPC error is judged", () => {
    const rpcErr = (message: string, cause?: unknown) =>
      Object.assign(new Error(message), { code: -32602, ...(cause ? { cause } : {}) });
    const httpErr = (status: number, cause?: unknown) =>
      Object.assign(new Error(`HTTP ${status}`), {
        name: "HttpRequestError",
        status,
        ...(cause ? { cause } : {}),
      });
    const unsupported = "block tag finalized is not supported";
    expect(isUnsupportedBlockTagError(httpErr(429, rpcErr(unsupported)))).toBe(false);
    expect(isUnsupportedBlockTagError(httpErr(503, rpcErr(unsupported)))).toBe(false);
    expect(isUnsupportedBlockTagError(rpcErr(unsupported, rpcErr("invalid params")))).toBe(false);
    expect(isUnsupportedBlockTagError(rpcErr("invalid params", rpcErr(unsupported)))).toBe(true);
    expect(isUnsupportedBlockTagError(rpcErr("outer", httpErr(503, rpcErr(unsupported))))).toBe(false);
    expect(
      isUnsupportedBlockTagError(
        Object.assign(new Error("x"), { cause: httpErr(429, { message: unsupported }) }),
      ),
    ).toBe(false);
  });
  it("only explicit unsupported-tag wording counts; JSON-RPC codes alone never do", () => {
    expect(isUnsupportedBlockTagError(tagError("finalized", "unsupported"))).toBe(true);
    for (const f of [
      "invalid_params",
      "method_not_found",
      "not_found",
      "timeout",
      "http429",
      "http503",
    ] as const)
      expect(isUnsupportedBlockTagError(tagError("finalized", f)), f).toBe(false);
  });

  it("no receipt → submitted; status 0 → reverted", async () => {
    expect(
      (await readDeploymentProgress(fakeEth({ head: DEPLOY, receipt: "none" }).eth, TX, NOW)).state,
    ).toBe("submitted");
    expect(
      (await readDeploymentProgress(fakeEth({ head: DEPLOY + 20n, receipt: "reverted" }).eth, TX, NOW)).state,
    ).toBe("reverted");
  });

  it("an RPC failure throws (shown as temporarily unavailable), it never becomes a failed deployment", async () => {
    await expect(readDeploymentProgress(fakeEth({ head: 0n, down: true }).eth, TX, NOW)).rejects.toThrow();
  });
});

describe("polling interval", () => {
  it("30–60 s with bounded backoff", () => {
    expect(nextPollMs({ failures: 0, state: "awaiting_finality" })).toBe(30_000);
    expect(nextPollMs({ failures: 0, state: "finality_delayed" })).toBe(60_000);
    expect(nextPollMs({ failures: 1 })).toBe(30_000);
    expect(nextPollMs({ failures: 2 })).toBe(60_000);
    expect(nextPollMs({ failures: 50 })).toBe(60_000);
  });
});

/** Manual timer so tests can step through polls deterministically. */
function harness(chain: Chain, register = vi.fn(async () => "registered" as const)) {
  const { eth, calls } = fakeEth(chain);
  const views: WatcherView[] = [];
  let pending: { fn: () => void; ms: number } | undefined;
  const w = new DeploymentWatcher({
    eth,
    txHash: TX,
    register,
    onChange: (v) => views.push(v),
    now: () => NOW,
    setTimer: (fn, ms) => {
      pending = { fn, ms };
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      pending = undefined;
    },
  });
  const tick = async () => {
    const p = pending;
    pending = undefined;
    p?.fn();
    await w.refresh();
  };
  return { w, views, calls, register, tick, next: () => pending, last: () => views[views.length - 1] };
}

describe("DeploymentWatcher", () => {
  it("keeps waiting well beyond three minutes (no terminal attempt limit) and registers only once ready", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 5_000n };
    const h = harness(chain);
    await h.w.refresh();
    for (let i = 0; i < 200; i++) await h.tick(); // ≥ 100 minutes at 30 s
    expect(h.register).not.toHaveBeenCalled();
    expect(h.last()?.progress?.state).toBe("awaiting_finality");
    expect(h.next()).toBeDefined(); // still scheduled

    chain.finalized = DEPLOY; // finality advances
    await h.tick();
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(h.last()?.registered).toBe(true);
    expect(h.next()).toBeUndefined(); // done: polling stops
  });

  it("finalized advancing reduces remaining blocks", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 300n };
    const h = harness(chain);
    await h.w.refresh();
    expect(h.last()?.progress?.remaining).toBe(300n);
    chain.finalized = DEPLOY - 100n;
    await h.tick();
    expect(h.last()?.progress?.remaining).toBe(100n);
  });

  it("RPC unavailable → temporary state with backoff, keeps the last status, then recovers", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 10n };
    const h = harness(chain);
    await h.w.refresh();
    const before = h.last()?.progress;
    chain.down = true;
    await h.tick();
    expect(h.last()?.rpcUnavailable).toBe(true);
    expect(h.last()?.progress).toBe(before); // not replaced by a failure
    expect(h.last()?.error).toBeUndefined();
    await h.tick();
    expect(h.next()?.ms).toBe(60_000); // bounded backoff
    chain.down = false;
    chain.finalized = DEPLOY;
    await h.tick();
    expect(h.last()?.rpcUnavailable).toBe(false);
    expect(h.last()?.registered).toBe(true);
  });

  it("a long RPC outage never ends polling: it resumes after recovery", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 10n, down: true };
    const h = harness(chain);
    await h.w.refresh();
    for (let i = 0; i < 100; i++) await h.tick();
    expect(h.next()?.ms).toBe(60_000);
    chain.down = false;
    chain.finalized = DEPLOY;
    await h.tick();
    expect(h.last()?.registered).toBe(true);
  });

  it("a server 'not final yet' answer keeps waiting (server T5 is authoritative)", async () => {
    const register = vi.fn(async () => "not_final" as const);
    const h = harness({ head: DEPLOY + 20n, finalized: DEPLOY }, register as never);
    await h.w.refresh();
    expect(register).toHaveBeenCalledTimes(1);
    expect(h.last()?.registered).toBe(false);
    expect(h.next()).toBeDefined();
  });

  it("a definitive server refusal stops polling and is shown", async () => {
    const register = vi.fn(async () => {
      throw new Error("deploy_invalid");
    });
    const h = harness({ head: DEPLOY + 20n, finalized: DEPLOY }, register as never);
    await h.w.refresh();
    expect(h.last()?.error).toBe("deploy_invalid");
    expect(h.next()).toBeUndefined();
  });

  it("browser reload: a new watcher from the persisted hash resumes the same deployment", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 10n };
    const first = harness(chain);
    await first.w.refresh();
    first.w.stop(); // page unload
    const resumed = harness(chain); // page reload: same TX from the progress store
    await resumed.w.refresh();
    expect(resumed.last()?.progress?.txHash).toBe(TX);
    expect(resumed.last()?.progress?.deployBlock).toBe(DEPLOY);
  });

  it("never sends a transaction: only read methods are used", async () => {
    const chain: Chain = { head: DEPLOY + 500n, finalized: DEPLOY - 10n };
    const h = harness(chain);
    await h.w.refresh();
    chain.down = true;
    await h.tick();
    chain.down = false;
    chain.receipt = "reverted";
    await h.tick();
    expect(h.last()?.progress?.state).toBe("reverted");
    expect(h.next()).toBeUndefined(); // a reverted deployment is reported, never retried automatically
    expect(new Set(h.calls)).toEqual(
      new Set(["eth_getTransactionReceipt", "eth_blockNumber", "eth_getBlockByNumber"]),
    );
    expect(h.register).not.toHaveBeenCalled();
  });

  it("only one check (and so one registration request) is in flight at a time", async () => {
    let release: () => void = () => {};
    const register = vi.fn(
      () =>
        new Promise<"registered">((r) => {
          release = () => r("registered");
        }),
    );
    const h = harness({ head: DEPLOY + 20n, finalized: DEPLOY }, register as never);
    const a = h.w.refresh();
    const b = h.w.refresh(); // "Check now" while the first check is running
    expect(b).toBe(a);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    release();
    await a;
    expect(register).toHaveBeenCalledTimes(1);
    expect(h.last()?.registered).toBe(true);
  });

  it("a stopped watcher (unmounted) never registers or reschedules", async () => {
    const h = harness({ head: DEPLOY + 20n, finalized: DEPLOY });
    h.w.stop();
    await h.w.refresh();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.next()).toBeUndefined();
  });
});
