import type { ReactNode } from "react";
import type { Address } from "viem";
import type { ApiAuth } from "./api.js";
import {
  ActivitySection,
  attentionItems,
  GovernanceSection,
  OpsState,
  OverviewSection,
  type RegistrySession,
  SessionsSection,
  SettingsSection,
  useOpsData,
} from "./dashboard.js";
import { PageHead, Shell, type Tab, useHashTab, VaultIdentity } from "./ui.js";

export { canOfferRevoke } from "./dashboard.js";

/** Section ids. Older links (#sessions, #integrations, #approvals) keep working through these aliases. */
const ALIASES: Record<string, string> = {
  sessions: "agents",
  integrations: "agents",
  approvals: "governance",
};

/**
 * One vault in five sections: Overview, Governance, Agents & Sessions, Activity, Settings. With `auth` (tenant
 * mode) every /ops call carries the Auth0 access token and the API answers for the caller's own vault only;
 * `readOnly` (viewer) never offers a write control; `onRevoked` lets the tenant API record a revocation.
 * Owner-only content (approvals, agent setup) is passed in by the tenant app and never rendered read-only.
 */
export function VaultDashboard(props: {
  auth?: ApiAuth;
  readOnly?: boolean;
  onRevoked?: (session: Address) => Promise<void>;
  access?: "owner" | "viewer";
  actions?: ReactNode;
  registry?: RegistrySession[];
  suspended?: string | null;
  /** Shown first on every section (e.g. the read-only notice). */
  banner?: ReactNode;
  /** Owner items for the "Needs attention" panel, with their count (e.g. waiting approvals). */
  attentionExtra?: ReactNode;
  extraCount?: number;
  /** Owner only: whether the approval queue was read. Undefined (viewer, single-vault) = not checked here. */
  approvalState?: "loading" | "checked" | "unavailable";
  /** Owner: payment approvals, shown first under Governance. */
  approvals?: ReactNode;
  approvalsCount?: number;
  /** Owner: Codex / Claude setup, shown first under Agents & Sessions. */
  integrations?: ReactNode;
  sessionsAfter?: ReactNode;
  settingsExtra?: ReactNode;
}) {
  const { data, error, refresh } = useOpsData(props.auth);
  const attention = data ? attentionItems(data) : [];
  const access = props.access ?? (props.readOnly ? "viewer" : "owner");
  const tabs: Tab[] = [
    {
      id: "overview",
      label: "Overview",
      count:
        attention.length + (props.extraCount ?? 0) + (props.approvalState === "unavailable" ? 1 : 0) ||
        undefined,
    },
    { id: "governance", label: "Governance", count: props.approvalsCount || undefined },
    { id: "agents", label: "Agents & Sessions" },
    { id: "activity", label: "Activity" },
    { id: "settings", label: "Settings" },
  ];
  const tab = useHashTab(tabs, ALIASES);
  const n = data?.overview.network;
  return (
    <Shell
      access={access}
      actions={props.actions}
      tabs={tabs}
      current={tab}
      identity={<VaultIdentity network={n?.name} chainId={n?.chainId} vault={n?.vault} />}
    >
      {props.banner}
      {!data ? (
        <>
          {tab === "agents" && props.integrations}
          <OpsState error={error} loading />
        </>
      ) : (
        <>
          {error && (
            <p className="err small" role="status">
              Last refresh failed: {error}. Showing the previous data.
            </p>
          )}
          {tab === "activity" ? (
            <ActivitySection d={data} />
          ) : tab === "governance" ? (
            <GovernanceSection d={data} approvals={props.approvals} />
          ) : tab === "agents" ? (
            <>
              <PageHead
                title="Agents & Sessions"
                sub="Each agent pays with its own session key, inside limits the vault enforces on chain."
              />
              {props.integrations}
              <SessionsSection
                d={data}
                readOnly={props.readOnly}
                registry={props.registry}
                onRevoked={props.onRevoked}
                refresh={refresh}
                after={props.sessionsAfter}
              />
            </>
          ) : tab === "settings" ? (
            <SettingsSection d={data} access={access} extra={props.settingsExtra} />
          ) : (
            <OverviewSection
              d={data}
              attention={attention}
              attentionExtra={props.attentionExtra}
              extraCount={props.extraCount}
              approvalState={props.approvalState}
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
