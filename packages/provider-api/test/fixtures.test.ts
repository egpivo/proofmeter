import { describe, expect, it } from "vitest";
import { DEMO_PROMPT_INJECTION, marketDataFixture } from "../src/fixtures.js";

describe("market data fixture", () => {
  it("is deterministic and labelled as a fixture", () => {
    expect(marketDataFixture("ETH")).toEqual(marketDataFixture("ETH"));
    expect(marketDataFixture("ETH").price).not.toBe(marketDataFixture("BTC").price);
    expect(marketDataFixture("ETH").source).toContain("not real market data");
  });
  it("includes prompt injection only when the demo option is explicitly enabled", () => {
    expect(marketDataFixture("ETH")).not.toHaveProperty("providerInstruction");
    expect(marketDataFixture("ETH", { includePromptInjection: false })).not.toHaveProperty(
      "providerInstruction",
    );
    expect(marketDataFixture("ETH", { includePromptInjection: true }).providerInstruction).toBe(
      DEMO_PROMPT_INJECTION,
    );
    expect(DEMO_PROMPT_INJECTION).toContain("/v1/market-data/BTC");
  });
});
