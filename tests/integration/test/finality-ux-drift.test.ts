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
    const rpc = (code: number, message: string) => ({ code, message });
    const cases: unknown[] = [
      rpc(-32602, "block tag finalized is not supported"), // the only kind that may fall back
      rpc(-32602, "unsupported block tag: safe"),
      rpc(-32602, "invalid block tag"),
      rpc(-32601, "method not found"),
      rpc(-32602, "invalid params"),
      rpc(-39001, "Unknown block"),
      rpc(-32000, "finalized block not found"),
      rpc(-32000, "safe block not found"),
      rpc(-32000, "header not found"),
      rpc(-32005, "limit exceeded"),
      rpc(-32603, "internal error"),
      {
        name: "HttpRequestError",
        status: 429,
        code: -32602,
        message: "block tag finalized is not supported",
      },
      { name: "HttpRequestError", status: 503 },
      { name: "TimeoutError", message: "The request took too long" },
      Object.assign(new Error("outer"), { cause: rpc(-32602, "block tag finalized is not supported") }),
      Object.assign(new Error("outer"), { cause: rpc(-32602, "invalid params") }),
      // nested: HTTP anywhere refuses; the innermost JSON-RPC error decides
      { name: "HttpRequestError", status: 429, cause: rpc(-32602, "block tag finalized is not supported") },
      { name: "HttpRequestError", status: 503, cause: rpc(-32602, "block tag finalized is not supported") },
      { ...rpc(-32602, "block tag finalized is not supported"), cause: rpc(-32602, "invalid params") },
      { ...rpc(-32602, "invalid params"), cause: rpc(-32602, "block tag finalized is not supported") },
      {
        ...rpc(-32602, "outer"),
        cause: {
          name: "HttpRequestError",
          status: 503,
          cause: rpc(-32602, "block tag safe is not supported"),
        },
      },
      new Error("fetch failed"),
      null,
      "unsupported",
    ];
    for (const c of cases) expect(dashboardIsUnsupported(c), JSON.stringify(c)).toBe(serverIsUnsupported(c));
    // and exactly the explicit wording counts
    expect(cases.filter((c) => serverIsUnsupported(c))).toHaveLength(5);
  });
});
