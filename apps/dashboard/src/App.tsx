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
import { type RevokeDeps, useRevokeOps } from "./revokeOps.js";
import { Notice, PageHead, Shell, type Tab, useHashTab, VaultIdentity } from "./ui.js";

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
  /** Tests only: wallet and receipt mocks for the revoke operation. */
  revokeDeps?: Partial<RevokeDeps>;
}) {
  const { data, error, refresh } = useOpsData(props.auth);
  // Owned here, not by the Sessions section, so a revoke in progress survives section switches.
  const revokes = useRevokeOps({ refresh, onRevoked: props.onRevoked, deps: props.revokeDeps });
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
      {props.suspended && (
        <Notice tone="bad" alert title="Hosted payments are paused">
          This vault's deployment failed re-verification ({props.suspended}). Vault data may be unavailable
          until it is resolved.
        </Notice>
      )}
      {tab === "governance" && (
        <PageHead
          title="Governance"
          sub="The rules every agent payment must pass. They are enforced by the PolicyVault contract, not by this Dashboard."
        />
      )}
      {tab === "agents" && (
        <PageHead
          title="Agents & Sessions"
          sub="Each agent pays with its own session key, inside limits the vault enforces on chain."
        />
      )}
      {/* Owner panels stay mounted across sections and independent of /ops, so an in-flight wallet action
          (e.g. Claude createSession) keeps its state and approvals stay reachable when vault data is down. */}
      {props.approvals && <div hidden={tab !== "governance"}>{props.approvals}</div>}
      {props.integrations && <div hidden={tab !== "agents"}>{props.integrations}</div>}
      {!data ? (
        <OpsState error={error} loading />
      ) : (
        <>
          {error && (
            <Notice tone="warn" alert title="Vault data is not current">
              Last refresh failed: {error}. Showing the previous data; it is retried every 15 seconds.
            </Notice>
          )}
          {tab === "activity" ? (
            <ActivitySection d={data} />
          ) : tab === "governance" ? (
            <GovernanceSection d={data} />
          ) : tab === "agents" ? (
            <SessionsSection
              d={data}
              readOnly={props.readOnly}
              registry={props.registry}
              revokes={props.readOnly ? undefined : revokes}
              after={props.sessionsAfter}
            />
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
              stale={!!error}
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
