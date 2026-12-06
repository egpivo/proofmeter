import { describe, expect, it } from "vitest";
import { parseRequireApproval } from "../src/approval-flag.js";

describe("REQUIRE_PAYMENT_APPROVAL (one server-side switch for the plugin gate and the delivery backstop)", () => {
  it("default off: hosted payments are autonomous", () => {
    expect(parseRequireApproval(undefined)).toBe(false);
    expect(parseRequireApproval("0")).toBe(false);
  });
  it("1 enables per-payment Owner approval", () => expect(parseRequireApproval("1")).toBe(true));
  it("any other value fails closed", () => {
    for (const v of ["", "true", "yes", "on", "01", " 1", "TRUE"])
      expect(() => parseRequireApproval(v), JSON.stringify(v)).toThrow(/must be unset, 0 or 1/);
  });
});
