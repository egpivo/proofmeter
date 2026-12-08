/**
 * The vault views shared by the Owner, the read-only Viewer and the single-vault Dashboard: Overview,
 * Activity and Sessions. Everything shown here comes from the read-only /ops API (on-chain facts, derived
 * summaries and, where labelled, off-chain observations). Nothing here can sign; the only write action is the
 * Owner's Revoke, which opens the Owner's own wallet (revoke.ts) and is never offered read-only.
 */

import type { OpsSession } from "@proofmeter/shared";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type ApiAuth, type DashboardData, loadDashboard } from "./api.js";
import { BudgetBarBlock, SourceTag, TimelineBlock, VelocityGauge } from "./blocks.js";
import { Button } from "./components/ui/button";
import { formatTime, formatUnits, shortHex } from "./format.js";
import { REVOKE_IN_FLIGHT, type RevokeOp, type RevokeOps, type RevokePhase } from "./revokeOps.js";
import { Addr, Badge, Notice, PageHead, Panel, PanelHead, type Tone, WalletMark } from "./ui.js";

/** The Revoke control is offered only for an active session and never in a read-only (viewer) Dashboard. */
export function canOfferRevoke(s: { status: string }, readOnly: boolean | undefined): boolean {
  return s.status === "active" && readOnly !== true;
}

export function useOpsData(auth?: ApiAuth) {
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState<string>();
  const refresh = useCallback(() => {
    loadDashboard(auth)
      .then((d) => {
        setData(d);
        setError(undefined);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [auth]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);
  return { data, error, refresh };
}

const big = (s: string) => BigInt(s);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const tokFmt = (decimals: number) => (raw: string | bigint) =>
  `${formatUnits(raw.toString(), decimals)} tUSD8`;

/** "in 6 days", "2 h ago": relative to now, for expiries and recent events. */
export function relTime(unix: number, now = Date.now() / 1000): string {
  const d = unix - now;
  const a = Math.abs(d);
  const v =
    a < 90
      ? `${Math.round(a)} s`
      : a < 5400
        ? `${Math.round(a / 60)} min`
        : a < 129_600
          ? `${Math.round(a / 3600)} h`
          : `${Math.round(a / 86_400)} days`;
  return d >= 0 ? `in ${v}` : `${v} ago`;
}

export interface Attention {
  key: string;
  tone: Tone;
  source?: "onchain" | "offchain-telemetry" | "derived";
  text: ReactNode;
}

/** Everything that may need a person's attention, from the ops data only (nothing invented). */
export function attentionItems(d: DashboardData): Attention[] {
  const out: Attention[] = [];
  if (d.overview.indexer.status === "stale")
    out.push({
      key: "index",
      tone: "bad",
      text: `The receipt index stopped (${d.overview.indexer.statusReason ?? "reorganised checkpoint"}); figures below may be incomplete until it is rebuilt.`,
    });
  const rec = d.visuals.budget.reconciliation;
  if (rec.status !== "reconciled")
    out.push({ key: "reconcile", tone: "warn", source: "derived", text: rec.message });
  const b = d.visuals.velocity.activeBlock;
  if (b)
    out.push({
      key: "velocity",
      tone: "bad",
      source: "offchain-telemetry",
      text: `${b.runtime} was blocked by ${b.reason} at ${formatTime(b.ts)}; it clears after its next successful payment.`,
    });
  for (const i of d.summaries.items.filter((x) => x.kind === "exception"))
    out.push({ key: `${i.code}-${i.subject ?? ""}-${i.text}`, tone: "warn", source: i.source, text: i.text });
  return out;
}

// ------------------------------------------------------------------ overview

export function StatusSummary(props: {
  d: DashboardData;
  attention: number;
  suspended?: string | null;
  /** Owner only. Undefined: this view cannot see an approval queue, so it says nothing about one. */
  approvalState?: "loading" | "checked" | "unavailable";
  /** The last refresh failed: the figures are from an earlier read. */
  stale?: boolean;
}) {
  const { overview: o, sessions } = props.d;
  const tok = tokFmt(o.network.tokenDecimals);
  const cap = big(o.onchain.ownerCapRaw);
  const spent = big(o.onchain.ownerSpentRaw);
  const spendable = min(big(o.onchain.ownerRemainingRaw), big(o.onchain.vaultBalanceRaw));
  const usedPct = cap === 0n ? 0 : Number((spent * 1000n) / cap) / 10;
  const active = sessions.filter((s) => s.status === "active");
  const inactive = sessions.length - active.length;
  const stale = o.indexer.status === "stale";
  return (
    <section className="summary" aria-label="Vault status">
      <div>
        <div className="label">Protection</div>
        <div className="value">
          {props.suspended ? (
            <Badge tone="bad">Paused</Badge>
          ) : props.stale ? (
            <Badge tone="warn">Not current</Badge>
          ) : stale ? (
            <Badge tone="warn">Index stopped</Badge>
          ) : (
            <Badge tone="ok">Enforced on chain</Badge>
          )}
        </div>
        <div className="sub">
          {props.suspended
            ? `Deployment re-verification failed (${props.suspended}).`
            : props.stale
              ? `Last successful read at block ${o.onchain.readAtBlock}; the latest refresh failed.`
              : `PolicyVault limits apply to every payment. Read at block ${o.onchain.readAtBlock}.`}
        </div>
      </div>
      <div>
        <div className="label">Agents can still spend</div>
        <div className="value">{tok(spendable)}</div>
        <div className={`meter ${usedPct >= 90 ? "bad" : usedPct >= 75 ? "warn" : ""}`}>
          <span style={{ width: `${Math.min(100, usedPct)}%` }} />
        </div>
        <div className="sub">
          {tok(spent)} of {tok(cap)} Owner cap used · vault holds {tok(o.onchain.vaultBalanceRaw)}
        </div>
      </div>
      <div>
        <div className="label">Payment sessions</div>
        <div className="value">{active.length} active</div>
        <div className="sub">
          {active.length
            ? active.map((s) => recordedAgent(s) ?? shortHex(s.address)).join(", ")
            : "No agent can pay right now"}
          {inactive ? ` · ${inactive} revoked or expired` : ""}
        </div>
      </div>
      <div>
        <div className="label">Needs attention</div>
        <div className="value">
          {props.approvalState === "unavailable" ? (
            <Badge tone="warn">{props.attention > 0 ? `${props.attention}+` : "Unknown"}</Badge>
          ) : props.attention === 0 && props.approvalState === "loading" ? (
            <Badge tone="neutral">Checking</Badge>
          ) : props.attention === 0 ? (
            <Badge tone="ok">Nothing</Badge>
          ) : (
            <Badge tone="warn">{props.attention}</Badge>
          )}
        </div>
        <div className="sub">{attentionSub(props.attention, props.approvalState)}</div>
      </div>
    </section>
  );
}

/** What "Needs attention" may truthfully claim: approvals are mentioned only when the queue was read. */
export function attentionSub(n: number, approvals?: "loading" | "checked" | "unavailable"): string {
  if (approvals === "unavailable") return "The approval queue could not be read. See the list below.";
  if (n > 0) return "See the list below.";
  if (approvals === "checked") return "No exceptions or waiting approvals.";
  if (approvals === "loading") return "No exceptions. Checking the approval queue…";
  return "No exceptions in the vault's on-chain data.";
}

export function AttentionPanel(props: { items: Attention[]; extra?: ReactNode }) {
  if (props.items.length === 0 && !props.extra) return null;
  return (
    <Panel aria-labelledby="attention-h">
      <PanelHead title={<span id="attention-h">Needs attention</span>} />
      {props.extra}
      {props.items.length > 0 && (
        <ul className="attention">
          {props.items.map((i) => (
            <li key={i.key}>
              <Badge tone={i.tone} plain>
                {i.tone === "bad" ? "Action" : "Check"}
              </Badge>
              <span>
                {i.source && <SourceTag source={i.source} />} {i.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function OverviewSection(props: {
  d: DashboardData;
  attention: Attention[];
  attentionExtra?: ReactNode;
  extraCount?: number;
  approvalState?: "loading" | "checked" | "unavailable";
  suspended?: string | null;
  stale?: boolean;
}) {
  const { d } = props;
  const dec = d.overview.network.tokenDecimals;
  return (
    <>
      <PageHead
        title="Overview"
        sub="Security state of this vault, what agents can still spend, and the latest on-chain activity."
      />
      <StatusSummary
        d={d}
        attention={props.attention.length + (props.extraCount ?? 0)}
        approvalState={props.approvalState}
        suspended={props.suspended}
        stale={props.stale}
      />
      <AttentionPanel items={props.attention} extra={props.attentionExtra} />
      <TimelineBlock t={d.timeline} decimals={dec} limit={5} title="Recent activity" />
      <p className="muted small">
        <a href="#activity">All receipts and activity</a> · <a href="#governance">Spending policy</a> ·{" "}
        <a href="#agents">Agents and sessions</a>
      </p>
    </>
  );
}

// ------------------------------------------------------------------ governance

/** Every session's on-chain limits in one table (the policy view; the cards on Agents & Sessions add actions). */
export function SessionLimitsTable(props: { d: DashboardData }) {
  const { overview: o, sessions } = props.d;
  const tok = tokFmt(o.network.tokenDecimals);
  return (
    <Panel>
      <PanelHead
        title={
          <>
            Session limits <SourceTag source="onchain" />
          </>
        }
        sub="Per-payment and per-session caps the vault enforces for each agent session key."
      />
      {sessions.length === 0 ? (
        <p className="muted">No sessions yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack">
            <thead>
              <tr>
                <th>Session</th>
                <th>Status</th>
                <th className="right">Per payment</th>
                <th className="right">Session cap</th>
                <th className="right">Remaining</th>
                <th>Expiry</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.address}>
                  <td data-label="Session">
                    {recordedAgent(s) ?? unlabelledName(s)} <Addr value={s.address} />
                  </td>
                  <td data-label="Status">{statusBadge(s)}</td>
                  <td data-label="Per payment" className="right num">
                    {tok(s.perTxCapRaw)}
                  </td>
                  <td data-label="Session cap" className="right num">
                    {tok(s.sessionCapRaw)}
                  </td>
                  <td data-label="Remaining" className="right num">
                    {tok(s.remainingRaw)} <span className="muted">({s.remainingPct}%)</span>
                  </td>
                  <td data-label="Expiry" title={formatTime(s.expiry)}>
                    {relTime(s.expiry)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function GovernanceSection(props: { d: DashboardData }) {
  const { d } = props;
  const dec = d.overview.network.tokenDecimals;
  return (
    <>
      <div className="blocks">
        <BudgetBarBlock b={d.visuals.budget} decimals={dec} />
        <VelocityGauge v={d.visuals.velocity} decimals={dec} />
      </div>
      <SessionLimitsTable d={d} />
    </>
  );
}

// ------------------------------------------------------------------ settings

export function SettingsSection(props: { d: DashboardData; access: "owner" | "viewer"; extra?: ReactNode }) {
  const n = props.d.overview.network;
  const ix = props.d.overview.indexer;
  const link = (path: string, v: string) =>
    n.explorerUrl ? (
      <a href={`${n.explorerUrl}/${path}/${v}`} target="_blank" rel="noreferrer">
        <code>{v}</code>
      </a>
    ) : (
      <code>{v}</code>
    );
  return (
    <>
      <PageHead
        title="Settings"
        sub="Vault configuration and access. Read from chain; nothing here can be edited."
      />
      <div className="grid-2">
        <Panel>
          <PanelHead
            title={
              <>
                Vault configuration <SourceTag source="onchain" />
              </>
            }
          />
          <dl className="kv">
            <dt>Network</dt>
            <dd>
              {n.name} (chain {n.chainId})
            </dd>
            <dt>PolicyVault</dt>
            <dd>{link("address", n.vault)}</dd>
            <dt>Owner (PolicyVault.owner)</dt>
            <dd>{n.owner ? link("address", n.owner) : <span className="muted">not reported</span>}</dd>
            <dt>Service registry</dt>
            <dd>{link("address", n.registry)}</dd>
            <dt>Payment token</dt>
            <dd>
              {link("address", n.token)} <span className="muted">· {n.tokenDecimals} decimals</span>
            </dd>
            <dt>Receipt index</dt>
            <dd>
              {ix.status === "ok" ? <Badge tone="ok">In sync</Badge> : <Badge tone="warn">{ix.status}</Badge>}{" "}
              <span className="muted">checkpoint block {ix.checkpointBlock ?? "—"}</span>
            </dd>
          </dl>
        </Panel>
        <Panel>
          <PanelHead title="Your access" />
          {props.access === "owner" ? (
            <p>
              You are the <b>Owner</b>. Policy changes, session creation and revocation are transactions you
              sign in your own wallet; the Dashboard never holds an Owner key.
            </p>
          ) : (
            <p>
              You have <b>read-only</b> access. You cannot send transactions, change policies or manage
              sessions.
            </p>
          )}
          {props.extra}
        </Panel>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ activity

export function ActivitySection(props: { d: DashboardData }) {
  const { overview: o, receipts, summaries, timeline } = props.d;
  const d = o.network.tokenDecimals;
  const tok = tokFmt(d);
  const plain = summaries.items.filter((i) => i.kind === "summary");
  return (
    <>
      <PageHead
        title="Activity"
        sub="Verified payment receipts and the on-chain event history of this vault."
      />
      <Panel>
        <PanelHead
          title={
            <>
              Payment receipts <SourceTag source="onchain" />
            </>
          }
          sub={`Verified PolicyVault payments of this vault, from the confirmed index (to block ${o.indexer.checkpointBlock ?? "—"}).`}
        />
        {receipts.length === 0 ? (
          <p className="muted">No payments yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="stack">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Agent</th>
                  <th>Session</th>
                  <th>Service</th>
                  <th className="right">Amount</th>
                  <th>Settlement check</th>
                  <th>Transaction</th>
                  <th>Request</th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((r) => (
                  <tr key={`${r.txHash}-${r.requestId}`}>
                    <td data-label="Time">{formatTime(r.timestamp)}</td>
                    <td data-label="Agent">
                      {recordedAgent({ label: r.runtime, address: r.session }) ?? (
                        <span className="muted">Not recorded</span>
                      )}
                    </td>
                    <td data-label="Session">
                      <Addr value={r.session} />
                    </td>
                    <td data-label="Service">{r.serviceLabel ?? <Addr value={r.serviceId} />}</td>
                    <td data-label="Amount" className="right num">
                      {tok(r.amountRaw)}
                    </td>
                    <td data-label="Settlement check">
                      {r.verification === "verified" ? (
                        <Badge tone="ok">Receipt ↔ Transfer verified</Badge>
                      ) : (
                        <Badge tone="bad">Transfer mismatch</Badge>
                      )}
                    </td>
                    <td data-label="Transaction">
                      {r.explorerUrl ? (
                        <a href={r.explorerUrl} target="_blank" rel="noreferrer">
                          {shortHex(r.txHash)}
                        </a>
                      ) : (
                        <Addr value={r.txHash} />
                      )}
                    </td>
                    <td data-label="Request">
                      <Addr value={r.requestId} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <TimelineBlock t={timeline} decimals={d} />
      <Panel>
        <PanelHead
          title="Spending summaries"
          sub="Computed from indexed receipts; exceptions appear on the Overview."
        />
        <ul className="items">
          {plain.map((i) => (
            <li key={`${i.code}-${i.subject ?? ""}-${i.text}`}>
              <SourceTag source={i.source} /> {i.text}
            </li>
          ))}
        </ul>
        <details className="panel-foot">
          <summary>How summaries and exceptions are computed</summary>
          <p className="muted small">
            Current {summaries.rules.windowSec / 60} min vs the average {summaries.rules.windowSec / 60}-min
            spend over the preceding {summaries.rules.baselineSec / 60} min; needs ≥{" "}
            {summaries.rules.minBaselineObservations} baseline receipts; exception at ≥{" "}
            {summaries.rules.rateMultiplierThreshold}x; low budget at ≤ {summaries.rules.lowBudgetPct}%.
            Recent spend: {tok(o.derived.spentLast10mRaw)} in 10 min, {tok(o.derived.spentLast60mRaw)} in 60
            min. Blocked attempts are off-chain observations from the agent's own plugin (a refused payment
            broadcasts nothing and emits no Receipt).
          </p>
        </details>
      </Panel>
    </>
  );
}

// ------------------------------------------------------------------ sessions

/** Registry record of a session for the signed-in Owner (runtime and the recorded revocation). */
export interface RegistrySession {
  address: string;
  runtime: string;
  revokedAt: number | null;
}

const CUSTODY: Record<string, { name: string; key: string }> = {
  codex: { name: "Codex Desktop", key: "Local key, on the Owner's computer" },
  claude: { name: "Claude (Web and Mobile)", key: "Hosted key, sealed on the server" },
};

/** The agent recorded for a session, or null. Without a recorded label the API returns the address itself. */
export function recordedAgent(s: { label: string; address: string }): string | null {
  return s.label.toLowerCase() === s.address.toLowerCase() ? null : s.label;
}

/** Name for a session with no recorded agent. Never inferred from the address. */
export function unlabelledName(s: { status: string }): string {
  return s.status === "revoked"
    ? "Revoked session"
    : s.status === "expired"
      ? "Expired session"
      : "Unlabelled session";
}

function statusBadge(s: OpsSession) {
  return s.status === "active" ? (
    <Badge tone="ok">Active on chain</Badge>
  ) : s.status === "revoked" ? (
    <Badge tone="bad">Revoked on chain</Badge>
  ) : (
    <Badge tone="neutral">Expired</Badge>
  );
}

export function SessionCard(props: {
  s: OpsSession;
  decimals: number;
  registry?: RegistrySession;
  readOnly?: boolean;
  onRevoke?: () => void;
  /** A revoke for this session is waiting for the wallet or the chain. */
  revokeBusy?: boolean;
}) {
  const { s, registry } = props;
  const tok = tokFmt(props.decimals);
  const agent = recordedAgent(s);
  const runtime = registry?.runtime ?? agent?.split(" ")[0];
  const c = runtime ? CUSTODY[runtime] : undefined;
  const usedPct = 100 - s.remainingPct;
  return (
    <article className={`session ${s.status === "active" ? "" : "inactive"}`} data-testid="session">
      <div className="who">
        <div className="name">
          {c?.name ?? agent ?? unlabelledName(s)} {statusBadge(s)}
        </div>
        <div className="small muted">
          {c ? c.key : agent ? `Session label: ${agent}` : "No agent is recorded for this session key"}
        </div>
        <div className="small">
          <Addr value={s.address} />
          <span className="muted"> · generation {s.generation}</span>
        </div>
        {registry && (
          <div className="small muted">
            Account record:{" "}
            {registry.revokedAt
              ? `revocation recorded ${formatTime(registry.revokedAt)}`
              : s.status === "active"
                ? "active"
                : "revocation not yet recorded"}
          </div>
        )}
      </div>
      <div className="limits">
        <div>
          <div className="k">Per payment</div>
          <div className="v">{tok(s.perTxCapRaw)}</div>
        </div>
        <div>
          <div className="k">Session cap</div>
          <div className="v">{tok(s.sessionCapRaw)}</div>
        </div>
        <div>
          <div className="k">Remaining</div>
          <div className="v">
            {tok(s.remainingRaw)} <span className="muted">({s.remainingPct}%)</span>
          </div>
        </div>
        <div>
          <div className="k">{s.expiry * 1000 > Date.now() ? "Expires" : "Expired"}</div>
          <div className="v" title={formatTime(s.expiry)}>
            {relTime(s.expiry)}
          </div>
        </div>
        <div className="spend">
          <div className={`meter ${s.remainingPct <= 20 ? "warn" : ""}`} title={`${tok(s.spentRaw)} spent`}>
            <span style={{ width: `${Math.max(0, Math.min(100, usedPct))}%` }} />
          </div>
          <div className="small muted" style={{ marginTop: 4 }}>
            {tok(s.spentRaw)} spent of {tok(s.sessionCapRaw)}
          </div>
        </div>
      </div>
      <div>
        {canOfferRevoke(s, props.readOnly) && props.onRevoke && (
          <Button
            variant="destructive-outline"
            type="button"
            onClick={props.onRevoke}
            disabled={props.revokeBusy}
            aria-busy={props.revokeBusy || undefined}
          >
            {props.revokeBusy ? "Revoking…" : "Revoke…"} <WalletMark />
          </Button>
        )}
      </div>
    </article>
  );
}

function TxLink(props: { op: RevokeOp }) {
  const h = props.op.txHash;
  if (!h) return null;
  return props.op.txUrl ? (
    <a href={props.op.txUrl} target="_blank" rel="noreferrer" data-testid="revoke-tx">
      <code>{h}</code>
    </a>
  ) : (
    <code data-testid="revoke-tx">{h}</code>
  );
}

/** One revoke operation's status. "unknown" is never shown as a failure: the transaction may still land. */
export function RevokeNotice(props: { op: RevokeOp; onRecheck: () => void }) {
  const { op } = props;
  const who = op.label;
  const testId = `revoke-${op.phase}`;
  switch (op.phase) {
    case "wallet":
      return (
        <Notice tone="info" testId={testId} title={`Revoking ${who}`}>
          Confirm the revoke in your Owner wallet. Nothing has been sent yet.
        </Notice>
      );
    case "pending":
      return (
        <Notice tone="info" testId={testId} title={`Revoke of ${who} sent, waiting for confirmation`}>
          Transaction <TxLink op={op} />. Don't send another revoke for this session.
        </Notice>
      );
    case "unknown":
      return (
        <Notice tone="warn" testId={testId} title={`Revoke of ${who} sent, outcome not known yet`}>
          <p>
            Transaction <TxLink op={op} /> has no receipt yet ({op.message}). It may still be confirmed, so
            this is not a failure, and Revoke stays off for this session until it resolves or you reload the
            page. Check the transaction in your wallet or the explorer.
          </p>
          <Button variant="outline" size="sm" type="button" onClick={props.onRecheck}>
            Check again
          </Button>
        </Notice>
      );
    case "confirmed":
      return (
        <Notice tone="ok" testId={testId} title={`${who} revoked on chain`}>
          <p>
            Transaction <TxLink op={op} /> is confirmed. The session can no longer pay.
          </p>
          {op.record === "recording" && (
            <p className="muted small">Recording the revocation in your account…</p>
          )}
          {op.record === "failed" && (
            <p className="small">
              The revocation is confirmed on chain and payments are stopped, but recording it in your account
              failed: {op.recordError}. Your account may still list this session as active; this is not
              retried automatically.
            </p>
          )}
        </Notice>
      );
    case "replaced":
      return (
        <Notice tone="bad" alert testId={testId} title={`Revoke of ${who} did not happen`}>
          Transaction <TxLink op={op} /> was cancelled or replaced in your wallet by{" "}
          <code>{op.replacedBy}</code>, so the session was not revoked. Its on-chain status has been re-read;
          you can revoke again.
        </Notice>
      );
    case "reverted":
      return (
        <Notice tone="bad" alert testId={testId} title={`Revoke of ${who} failed on chain`}>
          Transaction <TxLink op={op} /> was reverted, so the session was not revoked by it. Its on-chain
          status has been re-read.
        </Notice>
      );
    case "cancelled":
      return (
        <Notice tone="warn" testId={testId}>
          {op.message}
        </Notice>
      );
    default:
      return (
        <Notice tone="bad" alert testId={testId}>
          {op.message}
        </Notice>
      );
  }
}

export function SessionsSection(props: {
  d: DashboardData;
  readOnly?: boolean;
  registry?: RegistrySession[];
  /** Revoke operations, owned by the vault Dashboard so they survive section switches. */
  revokes?: RevokeOps;
  after?: ReactNode;
}) {
  const { overview: o, sessions } = props.d;
  const ops = Object.values(props.revokes?.ops ?? {}).filter((op) =>
    sessions.some((s) => s.address.toLowerCase() === op.session.toLowerCase()),
  );
  const byAddr = new Map((props.registry ?? []).map((r) => [r.address.toLowerCase(), r]));
  const order = { active: 0, expired: 1, revoked: 2 } as const;
  const sorted = [...sessions].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <>
      <Panel>
        <PanelHead
          title={
            <>
              Payment sessions <SourceTag source="onchain" />
            </>
          }
          sub="Each agent pays with its own session key, inside limits the vault enforces on chain."
        />
        {ops.map((op) => (
          <RevokeNotice key={op.session} op={op} onRecheck={() => props.revokes?.recheck(op.session)} />
        ))}
        {sorted.length === 0 ? (
          <p className="muted">No sessions yet.</p>
        ) : (
          <div className="sessions">
            {sorted.map((s) => (
              <SessionCard
                key={s.address}
                s={s}
                decimals={o.network.tokenDecimals}
                registry={byAddr.get(s.address.toLowerCase())}
                readOnly={props.readOnly}
                revokeBusy={REVOKE_IN_FLIGHT.has(
                  props.revokes?.ops[s.address.toLowerCase()]?.phase as RevokePhase,
                )}
                onRevoke={
                  props.revokes
                    ? () =>
                        props.revokes?.start(s, {
                          vault: o.network.vault,
                          chainId: o.network.chainId,
                          explorerUrl: o.network.explorerUrl ?? undefined,
                        })
                    : undefined
                }
              />
            ))}
          </div>
        )}
        {!props.readOnly && (
          <p className="muted small panel-foot">
            Revoke opens your Owner wallet on chain {o.network.chainId}, connected as PolicyVault.owner(), and
            asks for explicit confirmation. Revoking on chain stops payments immediately; deleting a hosted
            Claude key is a separate step the server reports after revocation. No keys are stored in the
            browser.
          </p>
        )}
      </Panel>
      {props.after}
    </>
  );
}

/** Loading and error states shared by every vault view. */
export function OpsState(props: { error?: string; loading: boolean }) {
  if (props.error)
    return (
      <Notice tone="bad" alert title="Vault data is unavailable">
        <p>{props.error}</p>
        <p className="muted small">
          It is retried every 15 seconds. This read error did not change anything on chain; the vault keeps
          enforcing its limits.
        </p>
      </Notice>
    );
  if (props.loading) return <p className="muted">Loading vault data…</p>;
  return null;
}
