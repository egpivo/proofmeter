/**
 * PR #48 review (S1-S3): Owner panels (approvals, agent setup) stay mounted across section switches, so an
 * in-flight wallet action keeps its state, and they render even when the /ops vault data cannot be loaded.
 */
// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultDashboard } from "../src/App.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

describe("owner panels", () => {
  it("keep the same DOM node across sections and render while /ops is down", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    window.location.hash = "#agents";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <VaultDashboard
          access="owner"
          approvals={<div data-testid="approvals-slot">approvals</div>}
          integrations={<div data-testid="integrations-slot">setup</div>}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const panel = host.querySelector("[data-testid=integrations-slot]");
    expect(panel).not.toBeNull();
    expect(panel?.parentElement?.hidden).toBe(false);
    // approvals are reachable even though vault data failed to load
    expect(host.querySelector("[data-testid=approvals-slot]")).not.toBeNull();

    await act(async () => {
      window.location.hash = "#activity";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(host.querySelector("[data-testid=integrations-slot]")).toBe(panel);
    expect(panel?.parentElement?.hidden).toBe(true);

    await act(async () => {
      window.location.hash = "#agents";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(host.querySelector("[data-testid=integrations-slot]")).toBe(panel);
    expect(panel?.parentElement?.hidden).toBe(false);
    root.unmount();
  });
});
