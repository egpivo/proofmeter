// P1 on the Durable Object adapters: the ApprovalStore runs on the shim SQLite (transactionSync, no BEGIN),
// survives a new instance on the same path (DO restart: storage persists, objects are rebuilt), and keeps
// single-use consumption.
import { describe, expect, it } from "vitest";
import { ApprovalError, ApprovalStore } from "../../../packages/shared/src/node/approval-store.js";
import { DatabaseSync as ShimDb } from "../src/shims/sqlite.js";

const PATH = "/proofmeter/tenant/approvals.sqlite";
const q = {
  chainId: 44005,
  token: "0x00000000000000000000000000000000000000aA" as const,
  vault: "0x1B4ecd08476f2CD15Fea2686255556C35e47D249" as const,
  session: "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F" as const,
  serviceId: `0x${"11".repeat(32)}` as const,
  serviceVersion: 1,
  amountRaw: "10000",
  payee: "0x00000000000000000000000000000000000000bB" as const,
  requestId: `0x${"22".repeat(32)}` as const,
  resource: "/v1/market-data/ETH",
  issuedAt: "2026-12-05T00:00:00.000Z",
};
const code = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof ApprovalError ? e.code : String(e);
  }
};

describe("P1 approval store on the Durable Object storage adapter", () => {
  it("runs on the shim, persists across a rebuilt instance, and is single-use", () => {
    const s1 = new ApprovalStore(PATH);
    expect(s1.db).toBeInstanceOf(ShimDb);
    const i = s1.createForQuote(q);
    s1.decide(i.intentId, { vault: q.vault, decidedBy: "owner", expectedHash: i.intentHash, approve: true });
    // "restart": the object is rebuilt over the same storage
    const s2 = new ApprovalStore(PATH);
    expect(s2.byId(i.intentId)?.status).toBe("approved");
    expect(s2.consume(q.requestId, i.intentHash).status).toBe("consumed");
    expect(code(() => s1.consume(q.requestId, i.intentHash))).toBe("intent_already_consumed");
    expect(code(() => new ApprovalStore(PATH).consume(q.requestId, i.intentHash))).toBe(
      "intent_already_consumed",
    );
  });
  it("a failed transition leaves no partial state (transactionSync rollback)", () => {
    const s = new ApprovalStore("/proofmeter/tenant/approvals-2.sqlite");
    const i = s.createForQuote({ ...q, requestId: `0x${"33".repeat(32)}` });
    expect(
      code(() =>
        s.decide(i.intentId, {
          vault: q.vault,
          decidedBy: "o",
          expectedHash: `0x${"00".repeat(32)}`,
          approve: true,
        }),
      ),
    ).toBe("intent_hash_mismatch");
    expect(s.byId(i.intentId)?.status).toBe("awaiting_approval");
    expect(s.byId(i.intentId)?.decidedAt).toBeNull();
  });
});
