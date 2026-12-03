/** The Dashboard's deployment-status view must mirror the server's T5 policy exactly. */
import { DEFAULT_FINALITY, isUnsupportedBlockTagError as serverIsUnsupported } from "@proofmeter/tenant";
import { describe, expect, it } from "vitest";
import {
  isUnsupportedBlockTagError as dashboardIsUnsupported,
  FINALITY_CONFIRMATIONS,
  FINALITY_TAGS,
} from "../../../apps/dashboard/src/tenant/finality.js";

describe("finality UX mirrors T5", () => {
  it("same tags in the same order and the same confirmation floor", () => {
    expect([...FINALITY_TAGS]).toEqual([...DEFAULT_FINALITY.tags]);
    expect(FINALITY_CONFIRMATIONS).toBe(DEFAULT_FINALITY.confirmations);
  });

  it("same unsupported-tag vs transient classification on both sides", () => {
    const cases: unknown[] = [
      { code: -32601, message: "method not found" },
      { code: -32602, message: "invalid params" },
      { code: -39001, message: "Unknown block" },
      { code: -32000, message: "finalized block not found" },
      { code: -32000, message: "safe block not found" },
      { code: -32000, message: "header not found" },
      { code: -32005, message: "limit exceeded" },
      { code: -32603, message: "internal error" },
      { name: "HttpRequestError", status: 429, code: -32602 },
      { name: "HttpRequestError", status: 503 },
      { name: "TimeoutError", message: "The request took too long" },
      Object.assign(new Error("outer"), { cause: { code: -32602, message: "invalid params" } }),
      new Error("fetch failed"),
      null,
      "unsupported",
    ];
    for (const c of cases) expect(dashboardIsUnsupported(c), JSON.stringify(c)).toBe(serverIsUnsupported(c));
  });
});
