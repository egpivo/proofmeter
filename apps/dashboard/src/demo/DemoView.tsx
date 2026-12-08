import {
  type DemoEvent,
  type DemoEvidenceFile,
  type EvidenceOrigin,
  type EvidenceTier,
  originCategory,
  type Provenance,
  parseDemoEvidence,
  type SessionCard,
} from "@proofmeter/shared/demo-evidence";
import { useEffect, useState } from "react";
import { formatUnits, shortHex } from "../format.js";
import "./demo.css";

const TABS: Array<{ id: string; file: string; label: string; tier: EvidenceTier }> = [
  { id: "aevum", file: "aevum-replay.json", label: "Aevum evidence replay", tier: "LIVE_AEVUM_RECORDED" },
  { id: "anvil", file: "local-anvil.json", label: "Local Anvil adversarial test", tier: "LOCAL_ANVIL" },
  { id: "fork", file: "aevum-fork.json", label: "Aevum fork rehearsal", tier: "AEVUM_FORK" },
];
const TIER_CLASS: Record<EvidenceTier, string> = {
  LIVE_AEVUM_RECORDED: "t-live",
  LOCAL_ANVIL: "t-local",
  AEVUM_FORK: "t-fork",
};
const TIER_SHORT: Record<EvidenceTier, string> = {
  LIVE_AEVUM_RECORDED: "Aevum · recorded",
  LOCAL_ANVIL: "Local Anvil",
  AEVUM_FORK: "Aevum fork",
};
const ORIGIN_LABEL: Record<EvidenceOrigin, string> = {
  "scripted-mcp-client": "Claude scripted MCP client (not an LLM conversation)",
  "codex-desktop-llm-thread": "Codex Desktop LLM thread",
  "provider-api": "Provider response",
  "scripted-test-client": "Scripted test client (not an LLM)",
  "scripted-adversarial-client": "Scripted adversarial client (not an LLM)",
  "policy-vault-contract": "PolicyVault decision",
  "fork-eth-call": "Fork eth_call",
  "fork-local-transaction": "Fork-local transaction",
  "fork-rehearsal-output": "Fork rehearsal output",
  "recorded-aevum-state": "Recorded Aevum chain state (snapshots / final on-chain state)",
};

const hhmmss = (iso: string) => new Date(iso).toISOString().slice(11, 19);

function Badge({ p }: { p: Provenance }) {
  return (
    <div className="prov">
      {/* tier = execution environment; category + detail = origin of the evidence (kept separate) */}
      <span className={`pill ${TIER_CLASS[p.tier]}`} title="Execution environment">
        {TIER_SHORT[p.tier]}
      </span>
      <span className="pill category" title="Evidence origin">
        {originCategory(p)}
      </span>
      <span className="pill neutral">{ORIGIN_LABEL[p.origin]}</span>
      <span className="pill neutral">{hhmmss(p.timestamp)} UTC</span>
      <div className="src">source: {p.evidenceSource}</div>
    </div>
  );
}

function Session({ c }: { c: SessionCard }) {
  const d = c.budget.decimals;
  const cap = Number(c.budget.capRaw);
  const pct = cap === 0 ? 0 : Math.min(100, (Number(c.budget.spentRaw) / cap) * 100);
  return (
    <article className="dm-card dm-session">
      <h3>{c.title}</h3>
      <p className="actor">{c.actor}</p>
      <p className="addr">
        session <code>{shortHex(c.address)}</code>
      </p>
      <div className="dm-meter">
        <div className="dm-fill" style={{ width: `${pct}%` }} />
      </div>
      <p className="nums">
        spent {formatUnits(c.budget.spentRaw, d)} of {formatUnits(c.budget.capRaw, d)} {c.budget.symbol} ·
        per-tx limit {formatUnits(c.budget.perTxRaw, d)}
      </p>
      {c.receipt && (
        <p className="receipt">
          <span className="ok-mark">✓</span> receipt {formatUnits(c.receipt.amountRaw, d)} {c.budget.symbol} ·{" "}
          <code>{shortHex(c.receipt.txHash)}</code>
          {c.receipt.blockNumber ? ` · block ${c.receipt.blockNumber}` : ""}
        </p>
      )}
      <Badge p={c.prov} />
    </article>
  );
}

function Step({ e }: { e: DemoEvent }) {
  return (
    <li className={`step ${e.outcome}`}>
      <div className="dot">{e.outcome === "rejected" ? "✕" : e.outcome === "success" ? "✓" : "•"}</div>
      <div className="body">
        <div className="title">{e.title}</div>
        {e.detail && <div className="detail">{e.detail}</div>}
        <Badge p={e.prov} />
      </div>
    </li>
  );
}

function Drawer({ f }: { f: DemoEvidenceFile }) {
  const d = f.section.drawer;
  const c = d.counters;
  return (
    <details className="dm-card drawer" open>
      <summary>Evidence</summary>
      {c && (
        <div className="counters">
          <div className="counter zero">
            <div className="dm-label">signTransaction (refused request)</div>
            <div className="big">{c.refused.signTransaction}</div>
          </div>
          <div className="counter zero">
            <div className="dm-label">eth_sendRawTransaction</div>
            <div className="big">{c.refused.eth_sendRawTransaction}</div>
          </div>
          <div className="counter zero">
            <div className="dm-label">eth_sendTransaction</div>
            <div className="big">{c.refused.eth_sendTransaction}</div>
          </div>
          <p className="dm-muted ctl">
            Control, successful Codex ETH payment: signTransaction {c.control.signTransaction},
            eth_sendRawTransaction {c.control.eth_sendRawTransaction}
          </p>
        </div>
      )}
      <table className="snaps">
        <thead>
          <tr>
            <th>State</th>
            <th>OwnerSpent</th>
            <th>Vault balance</th>
            <th>Codex spent</th>
            <th>Codex nonce</th>
          </tr>
        </thead>
        <tbody>
          {d.snapshots.map((s) => (
            <tr key={s.label}>
              <td>{s.label}</td>
              <td>{formatUnits(s.ownerSpentRaw, 6)}</td>
              <td>{formatUnits(s.vaultBalanceRaw, 6)}</td>
              <td>{s.codexSpentRaw ? formatUnits(s.codexSpentRaw, 6) : "—"}</td>
              <td>{s.codexNonce ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.snapshots.length === 2 && d.snapshots[0] && d.snapshots[1] && (
        <p className={`same ${sameState(d.snapshots[0], d.snapshots[1]) ? "yes" : "no"}`}>
          {sameState(d.snapshots[0], d.snapshots[1]) ? "Identical before and after" : "State changed"}
        </p>
      )}
      <dl className="dm-items">
        {d.items.map((i) => (
          <div key={i.label}>
            <dt>{i.label}</dt>
            <dd>{i.value}</dd>
          </div>
        ))}
      </dl>
      <Badge p={d.prov} />
    </details>
  );
}
const sameState = (a: DemoEvidenceFile["section"]["drawer"]["snapshots"][number], b: typeof a) =>
  a.ownerSpentRaw === b.ownerSpentRaw &&
  a.vaultBalanceRaw === b.vaultBalanceRaw &&
  a.codexSpentRaw === b.codexSpentRaw &&
  a.codexNonce === b.codexNonce;

export function DemoView() {
  const initial = TABS.find((t) => `#${t.id}` === window.location.hash)?.id ?? "aevum";
  const [tab, setTab] = useState(initial);
  const [file, setFile] = useState<DemoEvidenceFile>();
  const [err, setErr] = useState<string>();
  const cur = TABS.find((t) => t.id === tab) ?? (TABS[0] as (typeof TABS)[number]);
  useEffect(() => {
    setFile(undefined);
    setErr(undefined);
    window.location.hash = cur.id;
    fetch(`/demo/${cur.file}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${cur.file}: HTTP ${r.status}`))))
      .then((j) => setFile(parseDemoEvidence(j)))
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, [cur]);

  return (
    <div className={`demo ${TIER_CLASS[cur.tier]}`}>
      <div className={`tier-banner ${TIER_CLASS[cur.tier]}`} role="status">
        {file ? file.section.banner : cur.label}
      </div>
      <main className="demo-wrap">
        <header className="demo-head">
          <div>
            <h1>ProofMeter</h1>
            <p className="tagline">
              An agent can hold spending authority. The payment boundary enforces it independently.
            </p>
          </div>
          <nav className="tabs">
            {TABS.map((t) => (
              <button
                type="button"
                key={t.id}
                className={t.id === tab ? "on" : ""}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>
        </header>
        {err && <p className="dm-err">Evidence unavailable: {err}</p>}
        {file && (
          <>
            <p className="subtitle">{file.section.subtitle}</p>
            {file.section.sessions.length > 0 && (
              <section className="dm-sessions">
                {file.section.sessions.map((c) => (
                  <Session key={c.key} c={c} />
                ))}
              </section>
            )}
            <section className="dm-card sequence">
              <h2>{cur.tier === "LOCAL_ANVIL" ? "Security event" : "What happened"}</h2>
              <ol>
                {file.section.sequence.map((e) => (
                  <Step key={e.id} e={e} />
                ))}
              </ol>
            </section>
            <Drawer f={file} />
            <section className="dm-limits">
              <h3>What this does not show</h3>
              <ul>
                {file.section.limitations.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
