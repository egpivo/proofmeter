import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AEVUM_TESTNET } from "@proofmeter/shared";
import type { PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { PaymentRefused, ProofMeterAgent } from "../src/agent.js";
import {
  allowedTools,
  PAYMENT_TOOLS,
  PROOFMETER_CAPABILITIES,
  type ProofmeterCapability,
  usesPaymentJournal,
} from "../src/capability.js";
import { readOnlyPluginSigner } from "../src/signer.js";
import { createMcpServer } from "../src/tools.js";

const ADDR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

/** Any RPC use fails the test: tool listing and refusals must never touch the chain. */
const noRpc = new Proxy(
  {},
  {
    get() {
      throw new Error("unexpected RPC access");
    },
  },
) as PublicClient;

async function listedTools(agent: Pick<ProofMeterAgent, "capability">): Promise<string[]> {
  const server = createMcpServer(agent as ProofMeterAgent);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "allowlist-test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return (await client.listTools()).tools.map((t) => t.name);
  } finally {
    await client.close();
    await server.close();
  }
}

const EXPECTED: Record<ProofmeterCapability, string[]> = {
  plugin_readonly: ["list_services", "get_budget", "get_receipts"],
  plugin_session: ["list_services", "get_budget", "pay_and_call", "recover_payment", "get_receipts"],
  owner_live: ["list_services", "get_budget", "pay_and_call", "recover_payment", "get_receipts"],
};

describe("explicit tool allowlist", () => {
  it("covers exactly the three existing capabilities", () => {
    expect([...PROOFMETER_CAPABILITIES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const cap of PROOFMETER_CAPABILITIES) {
    it(`${cap} registers exactly its approved tools`, async () => {
      expect([...allowedTools(cap)]).toEqual(EXPECTED[cap]);
      expect((await listedTools({ capability: cap })).sort()).toEqual([...EXPECTED[cap]].sort());
    });
  }

  it("plugin_readonly never exposes a payment tool", async () => {
    const tools = await listedTools({ capability: "plugin_readonly" });
    for (const t of PAYMENT_TOOLS) expect(tools).not.toContain(t);
  });

  it.each(["remote_readonly", "readonly", "", undefined, null, "OWNER_LIVE"])(
    "unknown capability %j registers no tools at all",
    (cap) => {
      expect(() => createMcpServer({ capability: cap } as unknown as ProofMeterAgent)).toThrow(
        /unknown PROOFMETER_CAPABILITY/,
      );
    },
  );

  it("allowedTools / usesPaymentJournal throw for values outside the union", () => {
    const bogus = "remote_readonly" as unknown as ProofmeterCapability;
    expect(() => allowedTools(bogus)).toThrow(/unsupported ProofMeter capability/);
    expect(() => usesPaymentJournal(bogus)).toThrow(/unsupported ProofMeter capability/);
  });

  it("journal ownership is unchanged: only plugin_readonly has no payment journal", () => {
    expect(usesPaymentJournal("plugin_readonly")).toBe(false);
    expect(usesPaymentJournal("plugin_session")).toBe(true);
    expect(usesPaymentJournal("owner_live")).toBe(true);
  });
});

describe("ProofMeterAgent capability is required", () => {
  const base = {
    cfg: AEVUM_TESTNET,
    publicClient: noRpc,
    signer: readOnlyPluginSigner(ADDR),
    runtime: "claude",
    providerUrl: "http://127.0.0.1:1",
  };

  it.each(["remote_readonly", "", undefined])("refuses capability %j (no owner_live default)", (cap) => {
    expect(
      () => new ProofMeterAgent({ ...base, capability: cap, mcpDbPath: "/nonexistent" } as never),
    ).toThrow(/unknown PROOFMETER_CAPABILITY/);
  });

  it("payment-capable capabilities still require an AuditStore", () => {
    for (const capability of ["plugin_session", "owner_live"] as const) {
      expect(() => new ProofMeterAgent({ ...base, capability })).toThrow(/requires an AuditStore/);
    }
  });

  it("plugin_readonly opens no journal and refuses pay, recover and reconcile before any RPC", async () => {
    const agent = new ProofMeterAgent({ ...base, capability: "plugin_readonly", mcpDbPath: "/nonexistent" });
    expect(() => agent.journal).toThrow(PaymentRefused);
    const refusals = [
      agent.payAndCall("/v1/market-data/ETH"),
      agent.recoverPayment(`0x${"1".repeat(64)}`, `0x${"2".repeat(64)}`),
      agent.reconcilePending(),
    ];
    for (const p of refusals) {
      await expect(p).rejects.toMatchObject({ reason: "plugin_readonly" });
    }
  });
});
