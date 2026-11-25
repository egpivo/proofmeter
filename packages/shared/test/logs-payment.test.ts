import { describe, expect, it } from "vitest";
import { blockRanges } from "../src/logs.js";
import { newRequestId, PaymentRequirementSchema } from "../src/payment.js";

describe("blockRanges", () => {
  it("splits inclusive ranges into chunks of at most 1,000 blocks", () => {
    const r = blockRanges(3_900_780n, 3_902_999n);
    expect(r).toEqual([
      [3_900_780n, 3_901_779n],
      [3_901_780n, 3_902_779n],
      [3_902_780n, 3_902_999n],
    ]);
    for (const [a, b] of r) expect(b - a + 1n <= 1000n).toBe(true);
  });
  it("single block and empty ranges", () => {
    expect(blockRanges(5n, 5n)).toEqual([[5n, 5n]]);
    expect(blockRanges(6n, 5n)).toEqual([]);
  });
});

describe("payment requirement", () => {
  it("request ids are unique bytes32", () => {
    const a = newRequestId();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(newRequestId()).not.toBe(a);
  });
  it("rejects malformed requirements", () => {
    expect(PaymentRequirementSchema.safeParse({ chainId: 1 }).success).toBe(false);
  });
});
