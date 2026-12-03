// @vitest-environment jsdom
/**
 * Auth0 redirect callback under React StrictMode: one client, one handleRedirectCallback, an authenticated
 * Dashboard, URL cleanup that keeps unrelated parameters and the hash, and a fresh login after a failure.
 */
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  handle: vi.fn(),
  isAuthenticated: vi.fn(),
  login: vi.fn(),
}));
vi.mock("@auth0/auth0-spa-js", () => ({
  createAuth0Client: sdk.create,
}));

import { resetAuthForTests, withoutCallbackParams } from "../src/tenant/auth.js";
import { TenantApp, type TenantConfig } from "../src/tenant/TenantApp.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONFIG: TenantConfig = {
  domain: "tenant.example.auth0.com",
  clientId: "client-id",
  audience: "https://api.example",
  apiBase: "",
  chainId: 44005,
};

let root: Root | undefined;
let host: HTMLElement;
let authenticated = false;

const mount = async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <StrictMode>
        <TenantApp config={CONFIG} />
      </StrictMode>,
    );
  });
  // let the shared initialization and the follow-up state updates settle
  for (let i = 0; i < 5; i++) await act(async () => {});
};

beforeEach(() => {
  resetAuthForTests();
  authenticated = false;
  sdk.create.mockReset().mockImplementation(async () => ({
    handleRedirectCallback: sdk.handle,
    isAuthenticated: sdk.isAuthenticated,
    loginWithRedirect: sdk.login,
    getTokenSilently: async () => "token",
    logout: vi.fn(),
  }));
  sdk.handle.mockReset().mockImplementation(async () => {
    authenticated = true;
    return {};
  });
  sdk.isAuthenticated.mockReset().mockImplementation(async () => authenticated);
  sdk.login.mockReset().mockResolvedValue(undefined);
  // /api/me never resolves: the authenticated shell ("Sign out") is what is asserted
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("Auth0 callback under StrictMode", () => {
  it("creates one client, handles the callback once, and shows the authenticated Dashboard", async () => {
    window.history.replaceState(
      null,
      "",
      "/?code=abc&state=xyz&iss=https%3A%2F%2Ftenant.example.auth0.com%2F&keep=1#frag",
    );
    await mount();
    expect(sdk.create).toHaveBeenCalledTimes(1);
    expect(sdk.handle).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Sign out");
    expect(host.textContent).not.toContain("Invalid state");
    expect(window.location.search).toBe("?keep=1");
    expect(window.location.hash).toBe("#frag");
  });

  it("without a callback, no callback is handled and Sign in is shown", async () => {
    await mount();
    expect(sdk.create).toHaveBeenCalledTimes(1);
    expect(sdk.handle).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Sign in");
  });

  it("a failed callback shows the error once, cleans the URL, and a fresh login can start", async () => {
    sdk.handle.mockReset().mockRejectedValue(new Error("Invalid state"));
    window.history.replaceState(null, "", "/?code=abc&state=xyz&view=x#h");
    await mount();
    expect(sdk.handle).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Invalid state");
    expect(window.location.search).toBe("?view=x");
    expect(window.location.hash).toBe("#h");

    const again = [...host.querySelectorAll("button")].find((b) => b.textContent === "Sign in again");
    expect(again).toBeDefined();
    await act(async () => again?.click());
    for (let i = 0; i < 3; i++) await act(async () => {});
    // the rejected initialization was forgotten: a new client is created, no callback is replayed
    expect(sdk.create).toHaveBeenCalledTimes(2);
    expect(sdk.handle).toHaveBeenCalledTimes(1);
    expect(sdk.login).toHaveBeenCalledTimes(1);
  });
});

describe("withoutCallbackParams", () => {
  it("removes only code and state", () => {
    expect(withoutCallbackParams("http://localhost:5173/p?a=1&code=c&state=s&iss=i&b=2#x")).toBe(
      "/p?a=1&b=2#x",
    );
    expect(withoutCallbackParams("http://localhost:5173/?code=c&state=s")).toBe("/");
  });
});
