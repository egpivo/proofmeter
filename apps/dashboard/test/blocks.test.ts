import { describe, expect, it } from "vitest";
import { pct } from "../src/blocks.js";

describe("budget bar geometry", () => {
  it("normalizes to OwnerCap with bigint-safe percentages", () => {
    expect(pct("30000", "120000")).toBe(25);
    expect(pct("70000", "120000")).toBe(58.33);
    expect(pct("1", "0")).toBe(0);
    expect(pct("120000000000000000000000000", "120000000000000000000000000")).toBe(100);
  });
});
