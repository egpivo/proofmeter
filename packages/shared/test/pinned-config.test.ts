import { describe, expect, it } from "vitest";
import { AEVUM_TESTNET, assertPinnedAevumConfig } from "../src/config.js";

describe("assertPinnedAevumConfig", () => {
  it("accepts the pinned Aevum config, including a tenant's own vault and another RPC URL", () => {
    expect(() => assertPinnedAevumConfig(AEVUM_TESTNET)).not.toThrow();
    expect(() =>
      assertPinnedAevumConfig({
        ...AEVUM_TESTNET,
        vault: "0x1B4ecd08476f2CD15Fea2686255556C35e47D249",
        rpcUrl: "https://example.invalid",
        token: AEVUM_TESTNET.token.toLowerCase() as `0x${string}`,
      }),
    ).not.toThrow();
  });
  it("refuses a wrong token, registry or decimals on chain 44005", () => {
    const other = "0x000000000000000000000000000000000000dEaD" as const;
    expect(() => assertPinnedAevumConfig({ ...AEVUM_TESTNET, token: other })).toThrow(/token/);
    expect(() => assertPinnedAevumConfig({ ...AEVUM_TESTNET, registry: other })).toThrow(/registry/);
    expect(() => assertPinnedAevumConfig({ ...AEVUM_TESTNET, tokenDecimals: 18 })).toThrow(/tokenDecimals/);
  });
  it("leaves local test chains alone (live signing is only enabled for 44005)", () => {
    expect(() =>
      assertPinnedAevumConfig({
        ...AEVUM_TESTNET,
        chainId: 31337,
        token: "0x000000000000000000000000000000000000dEaD",
      }),
    ).not.toThrow();
  });
});
