import type { ReactNode } from "react";
import type { Address } from "viem";
import type { ApiAuth } from "./api.js";
import {
  ActivitySection,
  attentionItems,
  OpsState,
  OverviewSection,
  type RegistrySession,
  SessionsSection,
  useOpsData,
} from "./dashboard.js";
import { Shell, type Tab, useHashTab, VaultIdentity } from "./ui.js";

export { canOfferRevoke } from "./dashboard.js";

/** Extra tabs only the Owner gets (approvals, integrations). Rendered inside the same shell. */
export interface ExtraTab extends Tab {
  render: () => ReactNode;
}

/**
 * One vault, three views (Overview, Activity, Sessions) plus optional Owner-only tabs. With `auth` (tenant
 * mode) every /ops call carries the Auth0 access token and the API answers for the caller's own vault only;
 * `readOnly` (viewer) never offers a write control; `onRevoked` lets the tenant API record a revocation.
 */
export function VaultDashboard(props: {
  auth?: ApiAuth;
  readOnly?: boolean;
  onRevoked?: (session: Address) => Promise<void>;
  access?: "owner" | "viewer";
  actions?: ReactNode;
  registry?: RegistrySession[];
  suspended?: string | null;
  /** Shown first on every view (e.g. the read-only notice). */
  banner?: ReactNode;
  /** Owner items for the "Needs attention" panel, with their count (e.g. waiting approvals). */
  attentionExtra?: ReactNode;
  extraCount?: number;
  sessionsAfter?: ReactNode;
  extraTabs?: ExtraTab[];
}) {
  const { data, error, refresh } = useOpsData(props.auth);
  const attention = data ? attentionItems(data) : [];
  const tabs: Tab[] = [
    { id: "overview", label: "Overview", count: attention.length + (props.extraCount ?? 0) || undefined },
    { id: "activity", label: "Activity" },
    { id: "sessions", label: "Sessions" },
    ...(props.extraTabs ?? []),
  ];
  const tab = useHashTab(tabs);
  const extra = props.extraTabs?.find((t) => t.id === tab);
  const n = data?.overview.network;
  return (
    <Shell
      access={props.access}
      actions={props.actions}
      tabs={tabs}
      current={tab}
      identity={<VaultIdentity network={n?.name} chainId={n?.chainId} vault={n?.vault} />}
    >
      {props.banner}
      {extra ? (
        extra.render()
      ) : !data ? (
        <OpsState error={error} loading />
      ) : (
        <>
          {error && (
            <p className="err small" role="status">
              Last refresh failed: {error}. Showing the previous data.
            </p>
          )}
          {tab === "activity" ? (
            <ActivitySection d={data} />
          ) : tab === "sessions" ? (
            <SessionsSection
              d={data}
              readOnly={props.readOnly}
              registry={props.registry}
              onRevoked={props.onRevoked}
              refresh={refresh}
              after={props.sessionsAfter}
            />
          ) : (
            <OverviewSection
              d={data}
              attention={attention}
              attentionExtra={props.attentionExtra}
              extraCount={props.extraCount}
              suspended={props.suspended}
            />
          )}
        </>
      )}
    </Shell>
  );
}

/** Single-vault Owner Dashboard (no Auth0 configured): the same views against the local ops API. */
export function App(
  props: { auth?: ApiAuth; onRevoked?: (session: Address) => Promise<void>; readOnly?: boolean } = {},
) {
  return (
    <VaultDashboard
      auth={props.auth}
      onRevoked={props.onRevoked}
      readOnly={props.readOnly}
      access={props.readOnly ? "viewer" : "owner"}
    />
  );
}
