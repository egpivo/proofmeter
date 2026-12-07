/** "Needs attention" must not claim more than was checked (PR #48 review). */
import { describe, expect, it } from "vitest";
import { attentionSub } from "../src/dashboard.js";

describe("attention summary copy", () => {
  it("mentions approvals only after the Owner's queue was read", () => {
    expect(attentionSub(0, "checked")).toBe("No exceptions or waiting approvals.");
  });
  it("never says 'no waiting approvals' to a viewer, who cannot see the queue", () => {
    const t = attentionSub(0, undefined);
    expect(t).not.toMatch(/approval/i);
    expect(t).toBe("No exceptions in the vault's on-chain data.");
  });
  it("reports an unreadable queue instead of zero", () => {
    expect(attentionSub(0, "unavailable")).toMatch(/could not be read/);
    expect(attentionSub(2, "unavailable")).toMatch(/could not be read/);
  });
  it("does not claim the queue is empty while it is still loading", () => {
    expect(attentionSub(0, "loading")).not.toMatch(/No .*waiting approvals/);
  });
});
