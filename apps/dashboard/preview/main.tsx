/**
 * Dev-only preview of the Dashboard with FAKE fixture data (see fixtures.ts). Not part of the production build.
 * Scenarios: ?s=owner (default) | viewer | approvals. Pick a tab with the URL hash (#activity, #integrations…).
 */
import { AEVUM_TESTNET, type IntentView, intentHash, quoteHash } from "@proofmeter/shared";
import { createRoot } from "react-dom/client";
import { VaultDashboard } from "../src/App.js";
import { OwnerDashboard, ViewerBanner } from "../src/tenant/TenantApp.js";
import type { Me, TenantApi } from "../src/tenant/tenantApi.js";
import "../src/styles.css";
import { CLAUDE, CODEX, installOpsFetch, OWNER, VAULT } from "./fixtures.js";

installOpsFetch();
const s = new URLSearchParams(location.search).get("s") ?? "owner";
const now = Math.floor(Date.now() / 1000);
const q = {
  chainId: 44005,
  token: AEVUM_TESTNET.token,
  vault: VAULT,
  serviceId: `0x${"11".repeat(32)}`,
  serviceVersion: 1,
  amountRaw: "10000",
  payee: "0x00000000000000000000000000000000000000bB",
  requestId: `0x${"22".repeat(32)}`,
  resource: "/v1/market-data/ETH",
  issuedAt: new Date((now - 60) * 1000).toISOString(),
} as const;
const qh = quoteHash(q as never);
const fakeIntent: IntentView = {
  ...q,
  intentId: "i-fixture",
  status: "awaiting_approval",
  session: CLAUDE,
  quoteHash: qh,
  intentHash: intentHash({
    ...(q as unknown as Parameters<typeof quoteHash>[0]),
    session: CLAUDE,
    quoteHash: qh,
    expiresAt: now + 540,
  }),
  createdAt: now - 60,
  expiresAt: now + 540,
  decidedAt: null,
  consumedAt: null,
};
const intents = s === "approvals" ? [fakeIntent] : [];
const api: TenantApi = {
  get: async <T,>(p: string) =>
    (p === "/api/approvals"
      ? { intents }
      : p === "/api/hosted-session/pending"
        ? { pending: null }
        : {}) as T,
  post: async <T,>() => ({}) as T,
};
const me: Me = {
  role: "owner",
  tenant: { tenantId: "t-fixture", ownerAddress: OWNER },
  vault: { address: VAULT, suspended: null },
  sessions: [{ address: CODEX, runtime: "codex", revokedAt: null }],
  onboardingStep: "ready",
  chainId: 44005,
};
const auth = { getToken: async () => "fixture", base: "" };
const signOut = (
  <button type="button" className="ghost small">
    Sign out
  </button>
);
createRoot(document.getElementById("root") as HTMLElement).render(
  s === "viewer" ? (
    <VaultDashboard
      auth={auth}
      readOnly
      access="viewer"
      actions={signOut}
      banner={<ViewerBanner vault={VAULT} />}
    />
  ) : (
    <OwnerDashboard
      api={api}
      auth={auth}
      me={me}
      config={{ chainId: 44005 } as never}
      reload={() => {}}
      actions={signOut}
    />
  ),
);
