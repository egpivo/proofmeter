import {
  type DemoEvidenceFile,
  type EvidenceOrigin,
  type EvidenceTier,
  originCategory,
  parseDemoEvidence,
  TIER_BANNER,
} from "@proofmeter/shared/demo-evidence";
import { describe, expect, it } from "vitest";

const prov = (over: Record<string, unknown> = {}) => ({
  tier: "LOCAL_ANVIL",
  origin: "scripted-test-client",
  timestamp: "2026-12-01T00:00:00Z",
  evidenceSource: "test",
  ...over,
});
const file = (over: Record<string, unknown> = {}, sessProv = prov()): DemoEvidenceFile =>
  ({
    schema: "proofmeter.demo-evidence/v1",
    generatedAt: "2026-12-01T00:00:00Z",
    section: {
      tier: "LOCAL_ANVIL",
      banner: TIER_BANNER.LOCAL_ANVIL,
      subtitle: "",
      sessions: [
        {
          key: "claude",
          title: "c",
          actor: "a",
          address: "0x1",
          budget: { perTxRaw: "1", capRaw: "1", spentRaw: "0", decimals: 6, symbol: "t" },
          prov: sessProv,
        },
      ],
      sequence: [{ id: "e", title: "t", outcome: "info", prov: prov() }],
      drawer: { snapshots: [], items: [], prov: prov() },
      limitations: [],
      ...over,
    },
  }) as unknown as DemoEvidenceFile;

describe("demo evidence provenance rules", () => {
  it("accepts a consistent single-tier file", () => {
    expect(() => parseDemoEvidence(file())).not.toThrow();
  });
  it("rejects a banner that does not match the tier", () => {
    expect(() => parseDemoEvidence(file({ banner: TIER_BANNER.LIVE_AEVUM_RECORDED }))).toThrow(/banner/);
  });
  it("rejects an event from a different tier (no mixing)", () => {
    const f = file({
      sequence: [{ id: "x", title: "t", outcome: "info", prov: prov({ tier: "LIVE_AEVUM_RECORDED" }) }],
    });
    expect(() => parseDemoEvidence(f)).toThrow(/differs from section tier/);
  });
  it("rejects an event without per-item provenance", () => {
    const f = file({ sequence: [{ id: "x", title: "t", outcome: "info" }] });
    expect(() => parseDemoEvidence(f)).toThrow(/missing provenance/);
  });
  it("rejects an LLM origin on a local-tier event", () => {
    const f = file({
      sequence: [
        { id: "x", title: "t", outcome: "info", prov: prov({ origin: "codex-desktop-llm-thread" }) },
      ],
    });
    expect(() => parseDemoEvidence(f)).toThrow(/LLM origin/);
  });
  it("rejects labelling the Claude session as an LLM", () => {
    const f = file({}, prov({ tier: "LOCAL_ANVIL", origin: "codex-desktop-llm-thread" }));
    expect(() => parseDemoEvidence(f)).toThrow();
  });
});

describe("evidence origin categories (separate from the execution tier)", () => {
  const ORIGINS: EvidenceOrigin[] = [
    "scripted-mcp-client",
    "codex-desktop-llm-thread",
    "provider-api",
    "scripted-test-client",
    "scripted-adversarial-client",
    "policy-vault-contract",
    "fork-eth-call",
    "recorded-aevum-state",
    "fork-local-transaction",
    "fork-rehearsal-output",
  ];
  const TIERS: EvidenceTier[] = ["LIVE_AEVUM_RECORDED", "LOCAL_ANVIL", "AEVUM_FORK"];

  it("maps every origin to the required category", () => {
    expect(originCategory({ origin: "codex-desktop-llm-thread", tier: "LIVE_AEVUM_RECORDED" })).toBe(
      "Live agent decision",
    );
    expect(originCategory({ origin: "scripted-adversarial-client", tier: "LOCAL_ANVIL" })).toBe(
      "Scripted test client",
    );
    expect(originCategory({ origin: "scripted-test-client", tier: "LOCAL_ANVIL" })).toBe(
      "Scripted test client",
    );
    expect(originCategory({ origin: "fork-eth-call", tier: "AEVUM_FORK" })).toBe("Contract-level fork call");
    expect(originCategory({ origin: "provider-api", tier: "LIVE_AEVUM_RECORDED" })).toBe("Provider response");
    expect(originCategory({ origin: "provider-api", tier: "LOCAL_ANVIL" })).toBe("Provider response");
    expect(originCategory({ origin: "policy-vault-contract", tier: "LOCAL_ANVIL" })).toBe(
      "Contract simulation (local Anvil)",
    );
  });

  it("Claude exception: the scripted MCP client is never a live agent decision, on any tier", () => {
    for (const tier of TIERS) {
      const c = originCategory({ origin: "scripted-mcp-client", tier });
      expect(c).toBe("Scripted MCP client");
      expect(c).not.toBe("Live agent decision");
    }
  });

  it("only the recorded LLM thread is a live agent decision; every origin has a category", () => {
    for (const origin of ORIGINS)
      for (const tier of TIERS) {
        const c = originCategory({ origin, tier });
        expect(c.length).toBeGreaterThan(0);
        expect(c === "Live agent decision").toBe(origin === "codex-desktop-llm-thread");
      }
    expect(() => originCategory({ origin: "llm" as EvidenceOrigin, tier: "LOCAL_ANVIL" })).toThrow(/unknown/);
  });

  it("the category never names an execution tier (tier and origin stay separate concepts)", () => {
    for (const origin of ORIGINS)
      for (const tier of TIERS) {
        const c = originCategory({ origin, tier });
        // the one origin whose category names the recorded chain state is checked separately below
        if (origin !== "recorded-aevum-state") expect(c).not.toMatch(/aevum|recorded|fork rehearsal/i);
        if (tier !== "LOCAL_ANVIL") expect(c).not.toMatch(/anvil/i);
      }
  });
});

describe("recorded Aevum state provenance (replay drawer)", () => {
  const live = (origin: EvidenceOrigin, evidenceSource: string) =>
    ({ tier: "LIVE_AEVUM_RECORDED", origin, timestamp: "2026-12-01T08:48:31Z", evidenceSource }) as const;

  it("Aevum snapshots map to Recorded Aevum state, not Provider response", () => {
    const c = originCategory(live("recorded-aevum-state", "demo-20261201-live/snapshots.jsonl"));
    expect(c).toBe("Recorded Aevum state");
    expect(c).not.toBe("Provider response");
  });

  it("the final on-chain state maps to Recorded Aevum state", () => {
    expect(originCategory(live("recorded-aevum-state", "demo-20261201-live/final-onchain-state.txt"))).toBe(
      "Recorded Aevum state",
    );
  });

  it("Provider response stays Provider response and Claude stays Scripted MCP client", () => {
    expect(originCategory(live("provider-api", "run.log"))).toBe("Provider response");
    expect(originCategory(live("scripted-mcp-client", "claude-payment.json"))).toBe("Scripted MCP client");
  });

  it("tier and category stay separate: the tier is still carried and validated on its own", () => {
    const ok = {
      schema: "proofmeter.demo-evidence/v1",
      generatedAt: "2026-12-01T00:00:00Z",
      section: {
        tier: "LIVE_AEVUM_RECORDED",
        banner: TIER_BANNER.LIVE_AEVUM_RECORDED,
        subtitle: "",
        sessions: [],
        sequence: [],
        drawer: { snapshots: [], items: [], prov: live("recorded-aevum-state", "snapshots.jsonl") },
        limitations: [],
      },
    };
    const parsed = parseDemoEvidence(ok);
    expect(parsed.section.drawer.prov.tier).toBe("LIVE_AEVUM_RECORDED");
    expect(originCategory(parsed.section.drawer.prov)).toBe("Recorded Aevum state");
    // recorded Aevum state is only valid inside the recorded live tier
    const local = JSON.parse(JSON.stringify(ok));
    local.section.tier = "LOCAL_ANVIL";
    local.section.banner = TIER_BANNER.LOCAL_ANVIL;
    local.section.drawer.prov.tier = "LOCAL_ANVIL";
    expect(() => parseDemoEvidence(local)).toThrow(/recorded Aevum state outside the recorded live tier/);
  });
});

describe("fork rehearsal provenance (fork-local transactions vs eth_call)", () => {
  const fork = (origin: EvidenceOrigin) =>
    ({
      tier: "AEVUM_FORK",
      origin,
      timestamp: "2026-12-01T06:39:31Z",
      evidenceSource: "fork-rehearsal.out",
    }) as const;
  it("ETH payments, the BTC eth_call and the rehearsal output share the fork category", () => {
    for (const o of ["fork-local-transaction", "fork-eth-call", "fork-rehearsal-output"] as const)
      expect(originCategory(fork(o))).toBe("Contract-level fork call");
  });
  it("fork origins are never a live agent decision or a recorded Aevum state", () => {
    for (const o of ["fork-local-transaction", "fork-eth-call", "fork-rehearsal-output"] as const) {
      expect(originCategory(fork(o))).not.toBe("Live agent decision");
      expect(originCategory(fork(o))).not.toBe("Recorded Aevum state");
    }
  });
});
