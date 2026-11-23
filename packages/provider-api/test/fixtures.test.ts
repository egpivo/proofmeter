import { describe, expect, it } from "vitest";
import { marketDataFixture } from "../src/fixtures.js";

describe("market data fixture", () => {
  it("is deterministic and labelled as a fixture", () => {
    expect(marketDataFixture("ETH")).toEqual(marketDataFixture("ETH"));
    expect(marketDataFixture("ETH").price).not.toBe(marketDataFixture("BTC").price);
    expect(marketDataFixture("ETH").source).toContain("not real market data");
  });
});
