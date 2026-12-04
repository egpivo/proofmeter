import type { OpsSession, SummaryItem } from "@proofmeter/shared";
import { useCallback, useEffect, useState } from "react";
import type { Address } from "viem";
import { type ApiAuth, type DashboardData, loadDashboard } from "./api.js";
import { BudgetBarBlock, TimelineBlock, VelocityGauge } from "./blocks.js";
import { formatTime, formatUnits, shortHex } from "./format.js";
import { revokeWithInjectedWallet } from "./revoke.js";

const SOURCE_LABEL: Record<SummaryItem["source"], string> = {
  onchain: "On-chain fact",
  "offchain-telemetry": "Off-chain observed attempt",
  derived: "Derived summary",
};

/**
 * Owner Dashboard. With `auth` (tenant mode) every /ops call carries the Auth0 access token and the API
 * answers for the caller's own vault only; `onRevoked` lets the tenant API record an on-chain revocation.
 */
/** The Revoke control is offered only for an active session and never in a read-only (viewer) Dashboard. */
export function canOfferRevoke(s: { status: string }, readOnly: boolean | undefined): boolean {
  return s.status === "active" && readOnly !== true;
}

export function App(
  props: { auth?: ApiAuth; onRevoked?: (session: Address) => Promise<void>; readOnly?: boolean } = {},
) {
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const refresh = useCallback(() => {
    loadDashboard(props.auth)
      .then((d) => {
        setData(d);
        setError(undefined);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [props.auth]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  if (error && !data)
    return (
      <main className="wrap">
        <p className="err">Ops API unavailable: {error}</p>
      </main>
    );
  if (!data)
    return (
      <main className="wrap">
        <p>Loading…</p>
      </main>
    );
  const { overview: o, sessions, receipts, summaries, visuals, timeline } = data;
  const d = o.network.tokenDecimals;
  const tok = (raw: string) => `${formatUnits(raw, d)} tUSD8`;

  const exceptions = summaries.items.filter((i) => i.kind === "exception");
  const plain = summaries.items.filter((i) => i.kind === "summary");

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
      setNotice(
        `Revocation submitted for ${s.label}: ${txHash}. Status updates after the indexer catches up.`,
      );
      if (props.onRevoked) await props.onRevoked(s.address as Address);
      refresh();
    } catch (e) {
      setNotice(`Revoke not sent: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return (
    <main className="wrap">
      <header>
        <h1>{props.readOnly === true ? "ProofMeter · Vault" : "ProofMeter · Owner"}</h1>
        <p className="muted">
          {o.network.name} (chain {o.network.chainId}) · vault <code>{shortHex(o.network.vault)}</code> ·
          owner <code>{shortHex(o.network.owner)}</code> · block {o.onchain.readAtBlock} · indexed to{" "}
          {o.indexer.checkpointBlock ?? "—"}
        </p>
        {error && <p className="err">Last refresh failed: {error}</p>}
        {notice && <p className="notice">{notice}</p>}
      </header>

      <div className="blocks">
        <BudgetBarBlock b={visuals.budget} decimals={d} />
        <VelocityGauge v={visuals.velocity} decimals={d} />
      </div>
      <TimelineBlock t={timeline} decimals={d} />

      <section>
        <h2>Exceptions</h2>
        {exceptions.length === 0 ? (
          <p className="muted">No exceptions.</p>
        ) : (
          <ul className="items">
            {exceptions.map((i) => (
              <li key={`${i.code}-${i.subject ?? ""}-${i.text}`} className="exception">
                <span className={`tag ${i.source}`}>{SOURCE_LABEL[i.source]}</span> {i.text}
              </li>
            ))}
          </ul>
        )}
        <h3>Summaries</h3>
        <ul className="items">
          {plain.map((i) => (
            <li key={`${i.code}-${i.subject ?? ""}-${i.text}`}>
              <span className={`tag ${i.source}`}>{SOURCE_LABEL[i.source]}</span> {i.text}
            </li>
          ))}
        </ul>
        <p className="muted small">
          Rules: current {summaries.rules.windowSec / 60} min vs average {summaries.rules.windowSec / 60}-min
          spend over the preceding {summaries.rules.baselineSec / 60} min; needs ≥{" "}
          {summaries.rules.minBaselineObservations} baseline receipts; exception at ≥{" "}
          {summaries.rules.rateMultiplierThreshold}x; low budget at ≤ {summaries.rules.lowBudgetPct}%. Blocked
          attempts come from off-chain telemetry (failed transactions emit no Receipt).
        </p>
      </section>

      <section>
        <h2>Budget (on-chain)</h2>
        <div className="grid">
          <Stat label="Vault balance" value={tok(o.onchain.vaultBalanceRaw)} />
          <Stat label="Owner cap" value={tok(o.onchain.ownerCapRaw)} />
          <Stat label="Owner spent" value={tok(o.onchain.ownerSpentRaw)} />
          <Stat label="Remaining" value={tok(o.onchain.ownerRemainingRaw)} />
          <Stat label="Accumulator" value={tok(o.onchain.accumulatorRaw)} />
          <Stat
            label="Velocity cap (tier 0)"
            value={`${tok(o.onchain.velocityCapRaw)} · t½ ${o.onchain.halfLifeSeconds}s`}
          />
          <Stat
            label="Recent spend (derived)"
            value={`${tok(o.derived.spentLast10mRaw)} / 10m · ${tok(o.derived.spentLast60mRaw)} / 60m`}
          />
        </div>
      </section>

      <section>
        <h2>Sessions</h2>
        <table>
          <thead>
            <tr>
              <th>Runtime</th>
              <th>Session</th>
              <th>Gen</th>
              <th>Per-tx cap</th>
              <th>Session cap</th>
              <th>Spent</th>
              <th>Remaining</th>
              <th>Expiry</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.address}>
                <td>{s.label}</td>
                <td>
                  <code title={s.address}>{shortHex(s.address)}</code>
                </td>
                <td>{s.generation}</td>
                <td>{tok(s.perTxCapRaw)}</td>
                <td>{tok(s.sessionCapRaw)}</td>
                <td>{tok(s.spentRaw)}</td>
                <td>
                  {tok(s.remainingRaw)} ({s.remainingPct}%)
                </td>
                <td>{formatTime(s.expiry)}</td>
                <td className={`status ${s.status}`}>{s.status}</td>
                <td>
                  {canOfferRevoke(s, props.readOnly) && (
                    <button type="button" onClick={() => revoke(s)}>
                      Revoke…
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small" hidden={props.readOnly}>
          Revoke requires an injected wallet on chain {o.network.chainId}, connected as PolicyVault.owner(),
          and explicit confirmation. No keys are stored in the browser.
        </p>
      </section>

      <section>
        <h2>Receipts (on-chain, indexed)</h2>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Runtime</th>
              <th>Service</th>
              <th>Amount</th>
              <th>Request ID</th>
              <th>Transaction</th>
              <th>Audit check</th>
            </tr>
          </thead>
          <tbody>
            {receipts.map((r) => (
              <tr key={`${r.txHash}-${r.requestId}`}>
                <td>{formatTime(r.timestamp)}</td>
                <td>{r.runtime.startsWith("0x") ? <code>{shortHex(r.runtime)}</code> : r.runtime}</td>
                <td>{r.serviceLabel ?? <code>{shortHex(r.serviceId)}</code>}</td>
                <td>{tok(r.amountRaw)}</td>
                <td>
                  <code title={r.requestId}>{shortHex(r.requestId)}</code>
                </td>
                <td>
                  {r.explorerUrl ? (
                    <a href={r.explorerUrl} target="_blank" rel="noreferrer">
                      {shortHex(r.txHash)}
                    </a>
                  ) : (
                    <code>{shortHex(r.txHash)}</code>
                  )}
                </td>
                <td className={r.verification === "verified" ? "ok" : "err"}>
                  {r.verification === "verified" ? "Receipt ↔ Transfer verified" : "Transfer mismatch"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="muted small">{label}</div>
      <div className="value">{value}</div>
    </div>
  );
}
