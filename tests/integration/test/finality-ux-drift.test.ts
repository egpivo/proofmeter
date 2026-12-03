/** The Dashboard's deployment-status view must mirror the server's T5 policy exactly. */
import { DEFAULT_FINALITY } from "@proofmeter/tenant";
import { describe, expect, it } from "vitest";
import { FINALITY_CONFIRMATIONS, FINALITY_TAGS } from "../../../apps/dashboard/src/tenant/finality.js";

describe("finality UX mirrors T5", () => {
  it("same tags in the same order and the same confirmation floor", () => {
    expect([...FINALITY_TAGS]).toEqual([...DEFAULT_FINALITY.tags]);
    expect(FINALITY_CONFIRMATIONS).toBe(DEFAULT_FINALITY.confirmations);
  });
});
