import type { OpsTimeline, OpsVisuals, TimelineEntry } from "@proofmeter/shared";
import { formatTime, formatUnits, shortHex } from "./format.js";
import { Panel } from "./ui.js";

export const SOURCE_LABEL = {
  onchain: "On-chain fact",
  "offchain-telemetry": "Off-chain observed attempt",
  derived: "Derived summary",
} as const;

export function SourceTag({ source }: { source: keyof typeof SOURCE_LABEL }) {
  return <span className={`tag ${source}`}>{SOURCE_LABEL[source]}</span>;
}

const PALETTE = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"];
const colorFor = (i: number) => PALETTE[i % PALETTE.length];

/** Share of `part` in `whole` as a CSS percentage (bigint-safe). */
export function pct(part: string, whole: string): number {
  const w = BigInt(whole);
  if (w === 0n) return 0;
  return Number((BigInt(part) * 10_000n) / w) / 100;
}

export function BudgetBarBlock({ b, decimals }: { b: OpsVisuals["budget"]; decimals: number }) {
  const tok = (raw: string) => `${formatUnits(raw, decimals)} tUSD8`;
  // Normalize to OwnerCap. If receipts exceed the cap (should be impossible), scale to the larger total.
  const scale = BigInt(b.receiptsTotalRaw) > BigInt(b.ownerCapRaw) ? b.receiptsTotalRaw : b.ownerCapRaw;
  const used = b.segments.reduce((a, s) => a + BigInt(s.amountRaw), 0n);
  const grey = BigInt(scale) > used ? (BigInt(scale) - used).toString() : "0";
  const rec = b.reconciliation;
  return (
    <Panel className="pm-block">
      <h2>
        Owner cap usage by agent <SourceTag source="onchain" />
      </h2>
      <p className="muted small">
        Verified payments of every session count against one Owner cap of {tok(b.ownerCapRaw)}.
      </p>
      <div className="bar" role="img" aria-label="Owner cap usage by runtime">
        {b.segments.map((s, i) => (
          <div
            key={s.runtime}
            className="seg"
            style={{ width: `${pct(s.amountRaw, scale)}%`, background: colorFor(i) }}
            title={`${s.runtime}: ${tok(s.amountRaw)} (${s.receipts} receipts)`}
          />
        ))}
        <div
          className="seg rest"
          style={{ width: `${pct(grey, scale)}%` }}
          title={`Remaining: ${tok(grey)}`}
        />
        <div className="cap-mark" style={{ left: `${pct(b.ownerCapRaw, scale)}%` }} title="OwnerCap" />
      </div>
      <div className="legend">
        {b.segments.map((s, i) => (
          <span key={s.runtime}>
            <i style={{ background: colorFor(i) }} /> {s.runtime} {tok(s.amountRaw)}
            {s.generations.length > 1 ? ` · ${s.generations.length} generations` : ""}
          </span>
        ))}
        <span>
          <i className="rest" /> Remaining {tok(b.remainingRaw)}
        </span>
        <span className="muted">
          OwnerCap {tok(b.ownerCapRaw)} · ownerSpent {tok(b.ownerSpentRaw)}
        </span>
      </div>
      <p className={rec.status === "reconciled" ? "muted small" : "err small"}>
        <SourceTag source="derived" /> {rec.message}
      </p>
    </Panel>
  );
}

export function VelocityGauge({ v, decimals }: { v: OpsVisuals["velocity"]; decimals: number }) {
  const tok = (raw: string) => `${formatUnits(raw, decimals)} tUSD8`;
  const red = v.status === "blocked";
  const pts = v.projection.points;
  const cap = Number(v.velocityCapRaw) || 1;
  const maxT = pts.at(-1)?.tSec || 1;
  const W = 240;
  const H = 70;
  const path = pts
    .map(
      (p, i) =>
        `${i ? "L" : "M"}${((p.tSec / maxT) * W).toFixed(1)},${(H - Math.min(1, p.accumulatorRaw / cap) * H).toFixed(1)}`,
    )
    .join(" ");
  return (
    <Panel className={red ? "pm-block danger" : "pm-block"}>
      <h2>
        Spending rate limit <SourceTag source="onchain" />
      </h2>
      <p className="muted small">
        Recent spending decays with a {v.halfLifeSec}s half-life; a payment that would exceed the cap is
        refused on chain.
      </p>
      <div className="gauge">
        <div className={`fill ${red ? "red" : ""}`} style={{ width: `${v.utilizationPct}%` }} />
      </div>
      <p className="small">
        Accumulator {tok(v.accumulatorRaw)} of tier-0 cap {tok(v.velocityCapRaw)} ({v.utilizationPct}%) ·
        half-life {v.halfLifeSec}s
      </p>
      {v.activeBlock && (
        <p className="err small">
          <SourceTag source="offchain-telemetry" /> {v.activeBlock.runtime} blocked by {v.activeBlock.reason}{" "}
          at {v.activeBlock.stage}
          {v.activeBlock.amountRaw ? ` (amount ${tok(v.activeBlock.amountRaw)})` : ""} ·{" "}
          {formatTime(v.activeBlock.ts)}. Clears after {v.activeBlock.runtime}'s next successful payment.
        </p>
      )}
      <svg
        viewBox={`0 0 ${W} ${H + 14}`}
        className="proj block h-auto w-full max-w-md"
        role="img"
        aria-label={v.projection.label}
      >
        <line x1={0} x2={W} y1={0} y2={0} className="capline" />
        <path d={path} fill="none" className="curve" />
        <text x={0} y={H + 12} className="axis">
          now
        </text>
        <text x={W} y={H + 12} textAnchor="end" className="axis">
          +{maxT}s
        </text>
      </svg>
      <p className="muted small">
        <SourceTag source="derived" /> {v.projection.label}. Top line = cap.
      </p>
    </Panel>
  );
}

const OUTCOME_TEXT: Record<TimelineEntry["outcome"], string> = {
  success: "Paid",
  revoked: "Session revoked",
  blocked: "Blocked",
  failed: "Failed",
  pending: "Pending",
  note: "",
};

const OUTCOME_CLASS: Record<TimelineEntry["outcome"], string> = {
  success: "ok",
  revoked: "warn",
  blocked: "err",
  failed: "err",
  pending: "muted",
  note: "muted",
};

export function TimelineBlock({
  t,
  decimals,
  limit = 25,
  title = "Timeline",
}: {
  t: OpsTimeline;
  decimals: number;
  limit?: number;
  title?: string;
}) {
  const entries = t.entries.slice(-limit).reverse();
  return (
    <Panel className="pm-block wide">
      <h2>{title}</h2>
      {entries.length === 0 ? (
        <p className="muted">No events yet.</p>
      ) : (
        <ol className="timeline">
          {entries.map((e) => (
            <li key={e.id} className={e.type}>
              <span className="when">{formatTime(e.ts)}</span>
              <span className="tagcell">
                <SourceTag source={e.source} />
              </span>
              <span className="what">
                <span className="rt">{e.runtime.startsWith("0x") ? shortHex(e.runtime) : e.runtime}</span>
                {e.outcome !== "note" && (
                  <span className={OUTCOME_CLASS[e.outcome]}>{OUTCOME_TEXT[e.outcome]}</span>
                )}
                {e.amountRaw && <span className="num">{formatUnits(e.amountRaw, decimals)} tUSD8</span>}
                {e.reason && <span className="reason">{e.reason}</span>}
                {e.type === "annotation" && <span className="muted">{e.text}</span>}
              </span>
              <span>
                {e.link.kind !== "none" &&
                  (e.link.url ? (
                    <a href={e.link.url} target="_blank" rel="noreferrer">
                      {e.link.kind === "transaction" && e.txHash ? shortHex(e.txHash) : e.link.label}
                    </a>
                  ) : (
                    <span className="muted small">{e.txHash ? shortHex(e.txHash) : e.link.label}</span>
                  ))}
              </span>
            </li>
          ))}
        </ol>
      )}
      <p className="muted small panel-foot">
        Latest {limit} events, newest first. Payments and revocations are on-chain transactions; blocked
        attempts are off-chain telemetry (a blocked simulation broadcasts nothing, so it links to the vault,
        not a transaction).
      </p>
    </Panel>
  );
}
