/** useWaitingApprovals: a failed read is "unavailable", never zero waiting payments (PR #48 review). */
// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { type ApprovalQueue, useWaitingApprovals } from "../src/tenant/TenantApp.js";
import { type TenantApi, TenantApiError } from "../src/tenant/tenantApi.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe(props: { api: TenantApi; onState: (q: ApprovalQueue) => void }) {
  props.onState(useWaitingApprovals(props.api, true));
  return null;
}

async function probe(api: TenantApi): Promise<ApprovalQueue> {
  let seen: ApprovalQueue = { state: "loading" };
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <Probe
        api={api}
        onState={(q) => {
          seen = q;
        }}
      />,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  root.unmount();
  return seen;
}

describe("approval queue state", () => {
  it("counts awaiting_approval intents after a successful read", async () => {
    const api: TenantApi = {
      get: async <T,>() => ({ intents: [{ status: "awaiting_approval" }, { status: "approved" }] }) as T,
      post: async <T,>() => ({}) as T,
    };
    expect(await probe(api)).toEqual({ state: "ok", waiting: 1 });
  });
  it("reports unavailable, not zero, when the read fails", async () => {
    const api: TenantApi = {
      get: async () => {
        throw new Error("503");
      },
      post: async <T,>() => ({}) as T,
    };
    expect(await probe(api)).toEqual({ state: "unavailable" });
  });
  it("treats a 404 (no approval queue on this deployment) as disabled, not as an alarm", async () => {
    const api: TenantApi = {
      get: async () => {
        throw new TenantApiError(404, "not_found");
      },
      post: async <T,>() => ({}) as T,
    };
    expect(await probe(api)).toEqual({ state: "disabled" });
  });
});
