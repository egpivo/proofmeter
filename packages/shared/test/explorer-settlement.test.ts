import { readFileSync } from "node:fs";
import { join } from "node:path";
import { erc20Abi, type Hex, parseEventLogs } from "viem";
import { describe, expect, it } from "vitest";
import {
  AEVUM_TESTNET,
  BlockscoutExplorer,
  crossVerifyWithExplorer,
  ExplorerError,
  normalizeTopics,
  pinnedExplorerOrigin,
  policyVaultAbi,
  type VerificationResult,
} from "../src/index.js";

/**
 * H5 fixtures: the REAL Blockscout responses and RPC receipt of the M1 Aevum payment
 * (tx 0xc50573fd…4ee9, block 4,220,308), captured read-only on 2026-11-27. Each test mutates a copy.
 */
const FX = join(import.meta.dirname, "fixtures/blockscout-m1");
const load = (n: string) => JSON.parse(readFileSync(join(FX, `${n}.json`), "utf8"));
const TX = "0xc50573fd08065ee8bbd98db41386af22a661c823fcc54b2b2f374d410ecc4ee9" as Hex;
const ORIGIN = "https://explorer-test.qday.info";
const cfg = AEVUM_TESTNET;

/** The RPC-verified evidence verifyPayment() produces for M1, derived from the captured RPC receipt. */
function rpcEvidence(): VerificationResult {
  const rc = load("rpc-receipt");
  const logs = rc.logs; // hex fields as returned by the RPC; viem formats them
  const r = parseEventLogs({ abi: policyVaultAbi, eventName: "Receipt", logs })[0];
  const t = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })[0];
  if (!r || !t) throw new Error("fixture");
  return {
    status: "verified",
    txHash: TX,
    checks: [],
    blockNumber: BigInt(rc.blockNumber),
    blockHash: rc.blockHash,
    txSender: rc.from,
    txTo: rc.to,
    logCount: rc.logs.length,
    logs: rc.logs.map((l: Record<string, string | string[]>) => ({
      address: (l.address as string).toLowerCase(),
      logIndex: Number(l.logIndex),
      topics: (l.topics as string[]).map((x) => x.toLowerCase()),
      data: (l.data as string).toLowerCase(),
      blockNumber: BigInt(l.blockNumber as string),
      blockHash: (l.blockHash as string).toLowerCase(),
      txHash: (l.transactionHash as string).toLowerCase(),
    })),
    receipt: {
      owner: r.args.owner,
      session: r.args.session,
      serviceId: r.args.serviceId,
      requestId: r.args.requestId,
      payee: r.args.payee,
      amountRaw: r.args.amount,
      serviceVersion: Number(r.args.serviceVersion),
      appliedTier: Number(r.args.appliedTier),
      dataWatermark: r.args.dataWatermark,
      sessionGeneration: r.args.sessionGeneration,
      timestamp: r.args.timestamp,
      logIndex: r.logIndex,
    },
    transfer: {
      token: t.address,
      from: t.args.from,
      to: t.args.to,
      valueRaw: t.args.value,
      logIndex: t.logIndex,
    },
  };
}

type Route = {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  throws?: Error;
};
interface Fake {
  tx: Route;
  logs: Route | Route[];
  transfers: Route;
  block: Route;
}
const ok = (body: unknown): Route => ({ body });
function fake(mut: (f: Fake) => void = () => {}): { fetchImpl: typeof fetch; calls: string[] } {
  const f: Fake = {
    tx: ok(load("tx")),
    logs: ok(load("logs")),
    transfers: ok(load("transfers")),
    block: ok(load("block")),
  };
  mut(f);
  const calls: string[] = [];
  let logPage = 0;
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    calls.push(u.toString());
    expect(init?.redirect).toBe("manual");
    let route: Route;
    if (u.pathname === `/api/v2/transactions/${TX}`) route = f.tx;
    else if (u.pathname === `/api/v2/transactions/${TX}/logs`)
      route = Array.isArray(f.logs) ? (f.logs[logPage++] as Route) : f.logs;
    else if (u.pathname === `/api/v2/transactions/${TX}/token-transfers`) route = f.transfers;
    else if (u.pathname === "/api/v2/blocks/4220308") route = f.block;
    else route = { status: 404, body: { message: "Not found" } };
    if (route.throws) throw route.throws;
    return new Response(route.raw ?? JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json", ...(route.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
const verify = (
  mut?: (f: Fake) => void,
  rpc: VerificationResult = rpcEvidence(),
  o: { maxBytes?: number; maxPages?: number } = {},
) => crossVerifyWithExplorer(new BlockscoutExplorer({ origin: ORIGIN, ...fake(mut), ...o }), cfg, rpc);
const items = (f: Fake) => (f.logs as Route).body as { items: Record<string, unknown>[] };
const receiptLog = (f: Fake) => items(f).items[1] as Record<string, unknown>;
const transferLog = (f: Fake) => items(f).items[0] as Record<string, unknown>;
const flip = (h: string) => `${h.slice(0, -1)}${h.endsWith("0") ? "1" : "0"}`;
/** Replace one 32-byte word of the Receipt data (word 0 = owner, 1 payee, 2 amount, 3 version, 4 tier, 5 watermark, 6 generation, 7 timestamp). */
const setWord = (data: string, i: number, word: string) =>
  `0x${data.slice(2, 2 + i * 64)}${word}${data.slice(2 + (i + 1) * 64)}`;
const W = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

describe("H5 Blockscout adapter: origin, transport and schema bounds", () => {
  it("pins a bare https origin and refuses anything else", () => {
    expect(pinnedExplorerOrigin("https://explorer-test.qday.info")).toBe(ORIGIN);
    for (const bad of [
      "http://explorer-test.qday.info",
      "https://x.test/api",
      "https://u:p@x.test",
      "https://x.test?a=1",
      "ftp://x",
      "nonsense",
    ])
      expect(() => pinnedExplorerOrigin(bad)).toThrow();
  });

  it("normalizes trailing null topic padding but rejects a null before a real topic", () => {
    const a = `0x${"a".repeat(64)}`;
    expect(normalizeTopics([a, a, null, null])).toEqual([a, a]);
    expect(() => normalizeTopics([a, null, a])).toThrow(ExplorerError);
  });

  it("refuses redirects, oversize bodies and malformed JSON without following them", async () => {
    const e = (r: Route) =>
      new BlockscoutExplorer({
        origin: ORIGIN,
        fetchImpl: fake((f) => (f.tx = r)).fetchImpl,
        maxBytes: 4096,
      });
    await expect(
      e({ status: 302, body: {}, headers: { location: "https://evil.test" } }).transaction(TX),
    ).rejects.toMatchObject({ kind: "redirect" });
    await expect(e({ raw: "x".repeat(5000) }).transaction(TX)).rejects.toMatchObject({ kind: "oversize" });
    await expect(e({ raw: "{not json" }).transaction(TX)).rejects.toMatchObject({ kind: "malformed" });
  });
});

describe("H5 cross-verification: the M1 transaction agrees", () => {
  it("M1 explorer evidence agrees with the RPC evidence (captured fixture)", async () => {
    const v = await verify();
    expect(v).toMatchObject({ outcome: "agree", reason: "explorer_agrees", mismatches: [], origin: ORIGIN });
  });
});

describe("H5 pending: missing, lagging or unavailable evidence never implies failure", () => {
  const cases: [string, (f: Fake) => void, string][] = [
    [
      "404 transaction not indexed",
      (f) => (f.tx = { status: 404, body: { message: "Not found" } }),
      "explorer_not_indexed",
    ],
    [
      "tx indexed without a block (lag)",
      (f) => ((f.tx.body as Record<string, unknown>).block_number = null),
      "explorer_tx_unconfirmed",
    ],
    [
      "tx status not yet known",
      (f) => ((f.tx.body as Record<string, unknown>).status = null),
      "explorer_tx_unconfirmed",
    ],
    ["block not indexed", (f) => (f.block = { status: 404, body: {} }), "explorer_not_indexed"],
    ["fewer logs than the receipt", (f) => items(f).items.pop(), "explorer_logs_incomplete"],
    [
      "token transfers not indexed yet",
      (f) => (((f.transfers.body as Record<string, unknown>).items as unknown[]).length = 0),
      "explorer_token_transfers_not_indexed",
    ],
    ["500", (f) => (f.tx = { status: 500, body: {} }), "explorer_unavailable"],
    ["503 on logs", (f) => (f.logs = { status: 503, body: {} }), "explorer_unavailable"],
    ["429 rate limited", (f) => (f.tx = { status: 429, body: {} }), "explorer_unavailable"],
    [
      "timeout / network error",
      (f) => (f.tx = { throws: new DOMException("timed out", "TimeoutError") }),
      "explorer_unavailable",
    ],
  ];
  for (const [name, mut, reason] of cases)
    it(name, async () => {
      const v = await verify(mut);
      expect(v.outcome).toBe("pending");
      expect(v.reason).toBe(reason);
    });

  it("incomplete pagination (more pages than the bound) is pending, not agreement", async () => {
    const page = (f: Fake) => ({
      body: { ...items(f), next_page_params: { index: 1, block_number: 4220308 } },
    });
    const v = await verify((f) => (f.logs = [page(f), page(f)]), rpcEvidence(), { maxPages: 2 });
    expect(v).toMatchObject({ outcome: "pending", reason: "explorer_incomplete" });
  });

  it("pagination within the bound is followed and merged", async () => {
    const v = await verify((f) => {
      const all = items(f).items;
      f.logs = [
        { body: { items: [all[0]], next_page_params: { index: 0 } } },
        { body: { items: [all[1]], next_page_params: null } },
      ];
    });
    expect(v.outcome).toBe("agree");
  });
});

describe("H5 disagree: configuration, malformed evidence and mismatches fail closed", () => {
  const cases: [string, (f: Fake) => void, string, string[]?][] = [
    [
      "422 invalid parameters",
      (f) => (f.tx = { status: 422, body: { message: "Invalid parameter(s)" } }),
      "explorer_invalid_request",
    ],
    [
      "redirect",
      (f) => (f.tx = { status: 301, body: {}, headers: { location: "https://elsewhere.test" } }),
      "explorer_redirect",
    ],
    ["malformed tx schema", (f) => delete (f.tx.body as Record<string, unknown>).from, "explorer_malformed"],
    [
      "malformed log: null topic in the middle",
      (f) =>
        (receiptLog(f).topics = [(receiptLog(f).topics as string[])[0], null, `0x${"1".repeat(64)}`, null]),
      "explorer_malformed",
    ],
    ["malformed log: non-hex data", (f) => (receiptLog(f).data = "0xzz"), "explorer_malformed"],
    ["malformed log: bad address", (f) => (receiptLog(f).address = { hash: "0x1234" }), "explorer_malformed"],
    [
      "malformed transfer value",
      (f) =>
        ((
          ((f.transfers.body as Record<string, unknown>).items as Record<string, unknown>[])[0] as Record<
            string,
            unknown
          >
        ).total = { value: "-1" }),
      "explorer_malformed",
    ],
    [
      "tx failed on explorer",
      (f) => Object.assign(f.tx.body as object, { status: "error", result: "Reverted" }),
      "explorer_mismatch",
      ["transaction.status"],
    ],
    [
      "sender",
      (f) =>
        ((f.tx.body as Record<string, unknown>).from = {
          hash: "0x0000000000000000000000000000000000000001",
        }),
      "explorer_mismatch",
      ["transaction.from"],
    ],
    [
      "destination",
      (f) =>
        ((f.tx.body as Record<string, unknown>).to = { hash: "0x0000000000000000000000000000000000000001" }),
      "explorer_mismatch",
      ["transaction.to"],
    ],
    [
      "block number",
      (f) => ((f.tx.body as Record<string, unknown>).block_number = 4220309),
      "explorer_mismatch",
      ["transaction.blockNumber"],
    ],
    [
      "block hash (block endpoint)",
      (f) => ((f.block.body as Record<string, unknown>).hash = flip((f.block.body as { hash: string }).hash)),
      "explorer_block_identity_mismatch",
      ["block.hash"],
    ],
    [
      "block hash (log)",
      (f) => (receiptLog(f).block_hash = flip(receiptLog(f).block_hash as string)),
      "explorer_mismatch",
      ["logs.blockHash"],
    ],
    [
      "extra log",
      (f) => items(f).items.push({ ...transferLog(f), index: 2 }),
      "explorer_mismatch",
      ["logs.count"],
    ],
    ["duplicate log index", (f) => (transferLog(f).index = 1), "explorer_malformed"],
    [
      "receipt emitter not the vault",
      (f) => (receiptLog(f).address = { hash: "0x0000000000000000000000000000000000000002" }),
      "explorer_mismatch",
      ["receipt.count(0+1)"],
    ],
    [
      "receipt log index",
      (f) => {
        receiptLog(f).index = 0;
        transferLog(f).index = 1;
      },
      "explorer_mismatch",
    ],
    [
      "receipt session (topic 1)",
      (f) => ((receiptLog(f).topics as string[])[1] = `0x${"0".repeat(24)}${"1".repeat(40)}`),
      "explorer_mismatch",
      ["receipt.session"],
    ],
    [
      "receipt serviceId (topic 2)",
      (f) => ((receiptLog(f).topics as string[])[2] = flip((receiptLog(f).topics as string[])[2] as string)),
      "explorer_mismatch",
      ["receipt.serviceId"],
    ],
    [
      "receipt requestId (topic 3)",
      (f) => ((receiptLog(f).topics as string[])[3] = flip((receiptLog(f).topics as string[])[3] as string)),
      "explorer_mismatch",
      ["receipt.requestId"],
    ],
    [
      "receipt owner",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 0, W(1))),
      "explorer_mismatch",
      ["receipt.owner"],
    ],
    [
      "receipt payee",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 1, W(1))),
      "explorer_mismatch",
      ["receipt.payee"],
    ],
    [
      "receipt amount",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 2, W(10001))),
      "explorer_mismatch",
      ["receipt.amount"],
    ],
    [
      "receipt serviceVersion",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 3, W(2))),
      "explorer_mismatch",
      ["receipt.serviceVersion"],
    ],
    [
      "receipt appliedTier",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 4, W(1))),
      "explorer_mismatch",
      ["receipt.appliedTier"],
    ],
    [
      "receipt dataWatermark",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 5, W(7))),
      "explorer_mismatch",
      ["receipt.dataWatermark"],
    ],
    [
      "receipt sessionGeneration",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 6, W(3))),
      "explorer_mismatch",
      ["receipt.sessionGeneration"],
    ],
    [
      "receipt timestamp",
      (f) => (receiptLog(f).data = setWord(receiptLog(f).data as string, 7, W(1))),
      "explorer_mismatch",
      ["receipt.timestamp"],
    ],
    [
      "transfer emitter",
      (f) => (transferLog(f).address = { hash: "0x0000000000000000000000000000000000000003" }),
      "explorer_mismatch",
      ["transfer.emitter"],
    ],
    [
      "transfer value",
      (f) => (transferLog(f).data = `0x${W(9999)}`),
      "explorer_mismatch",
      ["transfer.value"],
    ],
    [
      "transfer to",
      (f) => ((transferLog(f).topics as string[])[2] = `0x${"0".repeat(24)}${"4".repeat(40)}`),
      "explorer_mismatch",
      ["transfer.to"],
    ],
    [
      "token-transfer index disagrees with logs",
      (f) =>
        ((
          ((f.transfers.body as Record<string, unknown>).items as Record<string, unknown>[])[0] as Record<
            string,
            unknown
          >
        ).log_index = 5),
      "explorer_mismatch",
      ["tokenTransfers.match"],
    ],
    [
      "token-transfer block hash differs",
      (f) => {
        const t = (
          (f.transfers.body as Record<string, unknown>).items as Record<string, unknown>[]
        )[0] as Record<string, unknown>;
        t.block_hash = flip(t.block_hash as string);
      },
      "explorer_mismatch",
      ["tokenTransfers.match"],
    ],
  ];
  for (const [name, mut, reason, mismatches] of cases)
    it(name, async () => {
      const v = await verify(mut);
      expect(v.outcome).toBe("disagree");
      expect(v.reason).toBe(reason);
      if (mismatches) expect(v.mismatches).toEqual(expect.arrayContaining(mismatches));
    });

  it("raw evidence mismatch with UNCHANGED decoded fields still disagrees (address-topic padding)", async () => {
    // Upper 12 bytes of the indexed `session` topic: an ABI decoder reads only the last 20 bytes, so the
    // decoded session is identical. Only the raw comparison against the RPC log catches it.
    const v = await verify((f) => {
      const topics = receiptLog(f).topics as string[];
      topics[1] = `0x${"ff".repeat(12)}${(topics[1] as string).slice(26)}`;
    });
    expect(v).toMatchObject({ outcome: "disagree", reason: "explorer_mismatch" });
    expect(v.mismatches).toEqual(["logs.topics"]);
  });

  it("raw data mismatch with unchanged decoded fields still disagrees (address-word padding)", async () => {
    const v = await verify((f) => {
      const d = receiptLog(f).data as string;
      receiptLog(f).data = `0x${"ab".repeat(12)}${d.slice(2 + 24)}`; // owner word: high bytes only
    });
    expect(v).toMatchObject({ outcome: "disagree" });
    expect(v.mismatches).toEqual(["logs.data"]);
  });

  it("missing RPC raw logs are incomplete RPC evidence and fail closed", async () => {
    const { logs: _drop, ...rest } = rpcEvidence();
    expect(await verify(undefined, rest as VerificationResult)).toMatchObject({
      outcome: "disagree",
      reason: "rpc_evidence_incomplete",
    });
  });

  it("incomplete RPC evidence is a configuration error and fails closed", async () => {
    const { blockHash: _drop, ...rest } = rpcEvidence();
    expect((await verify(undefined, rest as VerificationResult)).outcome).toBe("disagree");
  });

  it("an RPC block identity different from the explorer's is a disagreement (block changed)", async () => {
    const rpc = { ...rpcEvidence(), blockHash: `0x${"9".repeat(64)}` as Hex };
    expect(await verify(undefined, rpc)).toMatchObject({
      outcome: "disagree",
      reason: "explorer_block_identity_mismatch",
    });
  });
});

describe("default fetch binding (Cloudflare Workers)", () => {
  it("calls the global fetch unbound: a Workers-style receiver check never fails", async () => {
    const real = globalThis.fetch;
    let receiverOk = true;
    // Workers' fetch throws "Illegal invocation" when called with a foreign `this`; emulate that check.
    globalThis.fetch = function (this: unknown) {
      if (this !== undefined && this !== globalThis) {
        receiverOk = false;
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    } as typeof fetch;
    try {
      const ex = new BlockscoutExplorer({ origin: ORIGIN });
      await expect(ex.transaction(`0x${"1".repeat(64)}`)).rejects.toMatchObject({ kind: "not_found" });
      expect(receiverOk).toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });
});
