/**
 * The vault views shared by the Owner, the read-only Viewer and the single-vault Dashboard: Overview,
 * Activity and Sessions. Everything shown here comes from the read-only /ops API (on-chain facts, derived
 * summaries and, where labelled, off-chain observations). Nothing here can sign; the only write action is the
 * Owner's Revoke, which opens the Owner's own wallet (revoke.ts) and is never offered read-only.
 */
import type { OpsSession } from "@proofmeter/shared";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { Address } from "viem";
import { type ApiAuth, type DashboardData, loadDashboard } from "./api.js";
import { BudgetBarBlock, SourceTag, TimelineBlock, VelocityGauge } from "./blocks.js";
import { formatTime, formatUnits, shortHex } from "./format.js";
import { revokeWithInjectedWallet } from "./revoke.js";
import { Addr, Badge, Notice, PanelHead, type Tone, WalletMark } from "./ui.js";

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

export function StatusSummary(props: { d: DashboardData; attention: number; suspended?: string | null }) {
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
          ) : stale ? (
            <Badge tone="warn">Index stopped</Badge>
          ) : (
            <Badge tone="ok">Enforced on chain</Badge>
          )}
        </div>
        <div className="sub">
          {props.suspended
            ? `Deployment re-verification failed (${props.suspended}).`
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
          {active.length ? active.map((s) => s.label).join(", ") : "No agent can pay right now"}
          {inactive ? ` · ${inactive} revoked or expired` : ""}
        </div>
      </div>
      <div>
        <div className="label">Needs attention</div>
        <div className="value">
          {props.attention === 0 ? (
            <Badge tone="ok">Nothing</Badge>
          ) : (
            <Badge tone="warn">{props.attention}</Badge>
          )}
        </div>
        <div className="sub">
          {props.attention === 0 ? "No exceptions or waiting approvals." : "See the list below."}
        </div>
      </div>
    </section>
  );
}

export function AttentionPanel(props: { items: Attention[]; extra?: ReactNode }) {
  if (props.items.length === 0 && !props.extra) return null;
  return (
    <section className="panel" aria-labelledby="attention-h">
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
    </section>
  );
}

export function OverviewSection(props: {
  d: DashboardData;
  attention: Attention[];
  attentionExtra?: ReactNode;
  extraCount?: number;
  suspended?: string | null;
}) {
  const { d } = props;
  const dec = d.overview.network.tokenDecimals;
  return (
    <>
      <StatusSummary
        d={d}
        attention={props.attention.length + (props.extraCount ?? 0)}
        suspended={props.suspended}
      />
      <AttentionPanel items={props.attention} extra={props.attentionExtra} />
      <div className="blocks">
        <BudgetBarBlock b={d.visuals.budget} decimals={dec} />
        <VelocityGauge v={d.visuals.velocity} decimals={dec} />
      </div>
      <TimelineBlock t={d.timeline} decimals={dec} limit={5} title="Recent activity" />
      <p className="muted small">
        <a href="#activity">All receipts and activity</a> · <a href="#sessions">Sessions and limits</a>
      </p>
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
      <section className="panel">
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
                  <th>Service</th>
                  <th className="right">Amount</th>
                  <th>Request</th>
                  <th>Transaction</th>
                  <th>Settlement check</th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((r) => (
                  <tr key={`${r.txHash}-${r.requestId}`}>
                    <td data-label="Time">{formatTime(r.timestamp)}</td>
                    <td data-label="Agent">
                      {r.runtime.startsWith("0x") ? <Addr value={r.runtime} /> : r.runtime}
                    </td>
                    <td data-label="Service">{r.serviceLabel ?? <Addr value={r.serviceId} />}</td>
                    <td data-label="Amount" className="right num">
                      {tok(r.amountRaw)}
                    </td>
                    <td data-label="Request">
                      <Addr value={r.requestId} />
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
                    <td data-label="Settlement check">
                      {r.verification === "verified" ? (
                        <Badge tone="ok">Receipt ↔ Transfer verified</Badge>
                      ) : (
                        <Badge tone="bad">Transfer mismatch</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <TimelineBlock t={timeline} decimals={d} />
      <section className="panel">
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
      </section>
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
}) {
  const { s, registry } = props;
  const tok = tokFmt(props.decimals);
  const runtime = registry?.runtime ?? s.label.split(" ")[0] ?? s.label;
  const c = CUSTODY[runtime];
  const usedPct = 100 - s.remainingPct;
  return (
    <article className={`session ${s.status === "active" ? "" : "inactive"}`} data-testid="session">
      <div className="who">
        <div className="name">
          {c?.name ?? s.label} {statusBadge(s)}
        </div>
        <div className="small muted">{c ? c.key : `Session label: ${s.label}`}</div>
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
          <button type="button" className="danger" onClick={props.onRevoke}>
            Revoke… <WalletMark />
          </button>
        )}
      </div>
    </article>
  );
}

export function SessionsSection(props: {
  d: DashboardData;
  readOnly?: boolean;
  registry?: RegistrySession[];
  onRevoked?: (session: Address) => Promise<void>;
  refresh: () => void;
  after?: ReactNode;
}) {
  const { overview: o, sessions } = props.d;
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; text: string }>();
  async function revoke(s: OpsSession) {
    setNotice(undefined);
    try {
      const { txHash } = await revokeWithInjectedWallet({
        vault: o.network.vault as Address,
        session: s.address as Address,
        sessionLabel: s.label,
        expectedChainId: o.network.chainId,
        confirm: (m) => window.confirm(m),
      });
      setNotice({
        tone: "ok",
        text: `Revocation submitted for ${s.label}: ${txHash}. Status updates after the indexer catches up.`,
      });
      if (props.onRevoked) await props.onRevoked(s.address as Address);
      props.refresh();
    } catch (e) {
      setNotice({ tone: "bad", text: `Revoke not sent: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  const byAddr = new Map((props.registry ?? []).map((r) => [r.address.toLowerCase(), r]));
  const order = { active: 0, expired: 1, revoked: 2 } as const;
  const sorted = [...sessions].sort((a, b) => order[a.status] - order[b.status]);
  return (
    <>
      <section className="panel">
        <PanelHead
          title={
            <>
              Payment sessions <SourceTag source="onchain" />
            </>
          }
          sub="Each agent pays with its own session key, inside limits the vault enforces on chain."
        />
        {notice && (
          <Notice tone={notice.tone} alert={notice.tone === "bad"}>
            {notice.text}
          </Notice>
        )}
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
                onRevoke={() => void revoke(s)}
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
      </section>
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
        <p className="muted small">It is retried every 15 seconds. Nothing has changed on chain.</p>
      </Notice>
    );
  if (props.loading) return <p className="muted">Loading vault data…</p>;
  return null;
}
