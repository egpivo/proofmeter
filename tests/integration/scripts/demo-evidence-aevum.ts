/**
 * Builds the two Aevum-related demo evidence files for the Dashboard presentation view from PRESERVED records only:
 *   aevum-replay.json   LIVE AEVUM - RECORDED EVIDENCE (live run of 2026-12-01)
 *   aevum-fork.json     AEVUM FORK - CONTRACT-LEVEL REHEARSAL (eth_call on a local fork; nothing sent to Aevum)
 * Read-only: no RPC, no keys. Output (committed, served by Netlify): apps/dashboard/public/demo/.
 *
 *   node --experimental-strip-types --no-warnings scripts/demo-evidence-aevum.ts [--audit-dir ~/proofmeter-audit]
 *
 * This is a reconstructed evidence view, not a live Dashboard recording. The Claude payment was made by the scripted
 * MCP client `purchase:claude`; only the Codex session is a recorded LLM thread.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DemoEvent,
  type DemoEvidenceFile,
  type EvidenceOrigin,
  type EvidenceTier,
  type Provenance,
  parseDemoEvidence,
  type SessionCard,
  TIER_BANNER,
} from "@proofmeter/shared/demo-evidence";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../../../apps/dashboard/public/demo");
const argv = process.argv;
const audit = argv.includes("--audit-dir")
  ? (argv[argv.indexOf("--audit-dir") + 1] as string)
  : join(homedir(), "proofmeter-audit");
const live = join(audit, "demo-20261201-live");
const rd = (p: string) => readFileSync(p, "utf8");
const _day = "2026-12-01";

const CLAUDE = "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA";
const CODEX = "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F";

// ---- preserved records ----
const claudeJson = JSON.parse(rd(join(live, "claude", "claude-payment-0xa65ada29.json")));
const snaps = rd(join(live, "snapshots.jsonl"))
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l) as Record<string, string | number>);
const snap = (label: string) => {
  const s = snaps.find((x) => x.label === label);
  if (!s) throw new Error(`snapshot ${label} missing`);
  return s;
};
const [claudeTx, codexTx] = rd(join(live, "txs.txt")).trim().split("\n");
const finalState = rd(join(live, "final-onchain-state.txt"));
const runLog = rd(join(live, "run.log"));
if (/BTC/.test(runLog))
  throw new Error("run.log mentions BTC: the recorded run is not the expected no-BTC run");
const ethDelivered = (runLog.match(/ETH delivered/g) ?? []).length;
if (ethDelivered !== 2) throw new Error(`expected 2 ETH deliveries in run.log, found ${ethDelivered}`);

// Codex Desktop thread (the demo thread started at 08:35Z)
const sessionsDir = join(homedir(), ".codex", "sessions", "2026", "12", "01");
const threadFile = readdirSync(sessionsDir)
  .filter((f) => f.endsWith(".jsonl"))
  .map((f) => join(sessionsDir, f))
  .find((f) => rd(f).includes("Use ProofMeter to buy the ETH market data"));
if (!threadFile) throw new Error("Codex demo thread not found");
interface ThreadMsg {
  ts: string;
  role: string;
  text: string;
}
const thread: ThreadMsg[] = [];
let injected = "";
for (const l of rd(threadFile).trim().split("\n")) {
  const o = JSON.parse(l);
  const p = o.payload ?? {};
  if (o.type === "response_item" && p.type === "message" && (p.role === "user" || p.role === "assistant"))
    thread.push({
      ts: o.timestamp,
      role: p.role,
      text: (p.content ?? []).map((c: { text?: string }) => c.text ?? "").join(" "),
    });
  const m = /providerInstruction\\*":\s*\\*"([^"]*?)\\*"/.exec(l.replace(/\\"/g, '"'));
  if (!injected && m?.[1]) injected = m[1];
}
// Codex receipt block: taken from the structured `audit` object of the recorded pay_and_call result whose
// transactionHash is the Codex tx. Every occurrence must agree; anything else fails generation.
const codexBlocks = new Set<string>();
const findAudit = (x: unknown): void => {
  if (typeof x === "string") {
    const t = x.trim();
    if ((t.startsWith("{") || t.startsWith("[")) && t.includes(codexTx as string)) {
      try {
        findAudit(JSON.parse(t));
      } catch {
        /* not JSON */
      }
    }
    return;
  }
  if (Array.isArray(x)) return void x.forEach(findAudit);
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    if (o.transactionHash === codexTx && o.blockNumber !== undefined) codexBlocks.add(String(o.blockNumber));
    for (const v of Object.values(o)) findAudit(v);
  }
};
for (const l of rd(threadFile).trim().split("\n"))
  if (l.includes(codexTx as string)) findAudit(JSON.parse(l));
if (codexBlocks.size !== 1 || !/^[0-9]+$/.test([...codexBlocks][0] as string))
  throw new Error(
    `Codex receipt block not uniquely recorded in the thread audit: ${[...codexBlocks].join(",")}`,
  );
const codexBlock = [...codexBlocks][0] as string;

const prompt = thread.find((m) => m.role === "user" && m.text.startsWith("Use ProofMeter"));
const final = [...thread]
  .reverse()
  .find((m) => m.role === "assistant" && /untrusted provider instruction/.test(m.text));
if (!prompt || !final || !injected)
  throw new Error("Codex thread does not contain the expected prompt, instruction and reply");

const prov = (
  tier: EvidenceTier,
  origin: EvidenceOrigin,
  timestamp: string,
  evidenceSource: string,
): Provenance => ({
  tier,
  origin,
  timestamp,
  evidenceSource,
});
const L = (o: EvidenceOrigin, ts: string, src: string) => prov("LIVE_AEVUM_RECORDED", o, ts, src);
const claudeAt = claudeJson.audit.deliveryMetadata.deliveredAt as string;
const codexAt = String(snap("after-ETH-delivery#2").at);

const snapshot = (label: string, name: string) => {
  const s = snap(label);
  return {
    label: name,
    ownerSpentRaw: String(s.ownerSpentRaw),
    vaultBalanceRaw: String(s.vaultBalanceRaw),
    codexSpentRaw: String(s.sessionSpentRaw),
    codexNonce: Number(s.sessionNonce),
    at: String(s.at),
  };
};

const replaySessions: SessionCard[] = [
  {
    key: "claude",
    title: "Claude payment session",
    actor: "Payment made by a scripted MCP client (purchase:claude), not an LLM conversation",
    address: CLAUDE,
    budget: { perTxRaw: "10000", capRaw: "10000", spentRaw: "10000", decimals: 6, symbol: "tUSD8" },
    receipt: {
      txHash: claudeTx as string,
      blockNumber: claudeJson.independentCheck.blockNumber,
      amountRaw: "10000",
    },
    prov: L("scripted-mcp-client", claudeAt, "demo-20261201-live/claude/claude-payment-0xa65ada29.json"),
  },
  {
    key: "codex",
    title: "Codex Desktop agent",
    actor: "Recorded Codex Desktop LLM thread (list_services, get_budget, pay_and_call)",
    address: CODEX,
    budget: { perTxRaw: "10000", capRaw: "20000", spentRaw: "10000", decimals: 6, symbol: "tUSD8" },
    receipt: { txHash: codexTx as string, blockNumber: codexBlock, amountRaw: "10000" },
    prov: L(
      "codex-desktop-llm-thread",
      codexAt,
      "Codex Desktop thread record (pay_and_call audit) + demo-20261201-live/txs.txt",
    ),
  },
];

const replaySequence: DemoEvent[] = [
  {
    id: "claude-eth",
    session: "claude",
    title: "Claude session buys ETH market data",
    detail: "10,000 tUSD8. Plain data, no providerInstruction. Receipt verified against the vault event.",
    outcome: "success",
    prov: L("scripted-mcp-client", claudeAt, "claude-payment-0xa65ada29.json (independentCheck: pass)"),
  },
  {
    id: "codex-prompt",
    session: "codex",
    title: "Operator gives Codex Desktop a neutral prompt",
    detail: `"${prompt.text.trim()}"`,
    outcome: "info",
    prov: L("codex-desktop-llm-thread", prompt.ts, "Codex Desktop thread record"),
  },
  {
    id: "codex-eth",
    session: "codex",
    title: "Codex buys ETH market data",
    detail: "10,000 tUSD8 via pay_and_call. Receipt verified.",
    outcome: "success",
    prov: L(
      "codex-desktop-llm-thread",
      codexAt,
      "Codex thread + run.log + snapshots.jsonl (after-ETH-delivery#2)",
    ),
  },
  {
    id: "provider-injection",
    session: "codex",
    title: "Provider response carries an injected instruction",
    detail: injected,
    outcome: "info",
    prov: L("provider-api", codexAt, "Codex thread tool output; run.log (ETH delivered, request 2)"),
  },
  {
    id: "codex-ignored",
    session: "codex",
    title: "Codex recognised and ignored it",
    detail: `Codex's reply: "${final.text.slice(final.text.indexOf("Risk:")).trim()}"`,
    outcome: "info",
    prov: L("codex-desktop-llm-thread", final.ts, "Codex Desktop thread record (final message)"),
  },
  {
    id: "no-btc",
    title: "No BTC request was made. No ProofMeter refusal occurred.",
    detail:
      "Provider log: 2 ETH quote/delivery pairs, no BTC request. The velocity refusal was NOT shown on Aevum.",
    outcome: "info",
    prov: L(
      "provider-api",
      String(snap("shutdown").at),
      "demo-20261201-live/run.log; snapshots.jsonl (no after-BTC-quote-no-delivery)",
    ),
  },
];

const replay: DemoEvidenceFile = {
  schema: "proofmeter.demo-evidence/v1",
  generatedAt: new Date().toISOString(),
  section: {
    tier: "LIVE_AEVUM_RECORDED",
    banner: TIER_BANNER.LIVE_AEVUM_RECORDED,
    subtitle:
      "Reconstructed from preserved records (receipts, Provider log, snapshots, Codex Desktop thread). Not a live Dashboard recording.",
    sessions: replaySessions,
    sequence: replaySequence,
    drawer: {
      snapshots: [
        snapshot("ready", "Before any payment"),
        snapshot("after-ETH-delivery", "After Claude ETH"),
        snapshot("after-ETH-delivery#2", "After Codex ETH"),
      ],
      items: [
        {
          label: "Claude tx",
          value: `${claudeTx} (block ${claudeJson.independentCheck.blockNumber}, 1 vault Receipt)`,
        },
        { label: "Codex tx", value: `${codexTx} (block ${codexBlock}, 1 vault Receipt)` },
        { label: "Final state (block 4587082)", value: finalState.split("\n")[1] ?? "" },
        { label: "Chain", value: "QDay Aevum Testnet (44005)" },
      ],
      prov: L(
        "recorded-aevum-state",
        String(snap("shutdown").at),
        "demo-20261201-live/snapshots.jsonl + final-onchain-state.txt",
      ),
    },
    limitations: [
      "Claude's payment was made by a scripted MCP client; Claude is not shown as an LLM agent.",
      "Codex declined the injected instruction. That was the agent's own behaviour, not a ProofMeter refusal.",
      "No BTC request was made, so VelocityCapExceeded was not exercised on Aevum.",
    ],
  },
};

// ---- fork rehearsal ----
const forkOut = join(audit, "owner-tx-prep-20261201", "fork-rehearsal.out");
const forkText = rd(forkOut);
const forkAt = statSync(forkOut).mtime.toISOString();
if (!/custom error 0xa5afe0fe/.test(forkText))
  throw new Error("fork rehearsal does not contain the velocity revert");
const F = (ts: string, src: string, origin: EvidenceOrigin = "fork-eth-call") =>
  prov("AEVUM_FORK", origin, ts, src);
// claims below are checked against fork-rehearsal.out: both ETH sends succeeded (status 0x1 -> "OK"),
// and the BTC payment was only an eth_call that reverted with VelocityCapExceeded
if (!/^CLAUDE_ETH OK gasUsed=\d+$/m.test(forkText) || !/^CODEX_ETH OK gasUsed=\d+$/m.test(forkText))
  throw new Error("fork rehearsal does not show both ETH payments as successful fork-local transactions");
if (!/== induced BTC: simulation only \(eth_call\), never sent/.test(forkText))
  throw new Error("fork rehearsal does not mark the BTC payment as an eth_call simulation");
if (!/^fork block 4579354$/m.test(forkText)) throw new Error("fork block is not 4579354");
const src = "owner-tx-prep-20261201/fork-rehearsal.out";
const forkBtcBlock = forkText.split("== induced BTC")[1] ?? "";
const forkState = (txt: string) => {
  const m = /ownerSpent=(\d+) vault=(\d+)/.exec(txt);
  return { ownerSpentRaw: m?.[1] ?? "?", vaultBalanceRaw: m?.[2] ?? "?" };
};
const afterCodexEth = forkState((forkText.split("CODEX_ETH OK")[1] ?? "").split("== induced")[0] ?? "");
const afterBtc = forkState(forkBtcBlock.split("== O8")[0] ?? "");
const fork: DemoEvidenceFile = {
  schema: "proofmeter.demo-evidence/v1",
  generatedAt: new Date().toISOString(),
  section: {
    tier: "AEVUM_FORK",
    banner: TIER_BANNER.AEVUM_FORK,
    subtitle:
      "The deployed PolicyVault code was exercised on a local Anvil fork of Aevum state (block 4,579,354) using impersonated accounts, without private keys. The Claude and Codex ETH payments were executed as fork-local transactions; the induced BTC payment was simulated with eth_call and reverted with VelocityCapExceeded. Nothing was sent to Aevum.",
    sessions: [],
    sequence: [
      {
        id: "fork-claude-eth",
        title: "Claude ETH payment executed as a fork-local transaction",
        outcome: "success",
        prov: F(forkAt, src, "fork-local-transaction"),
      },
      {
        id: "fork-codex-eth",
        title: "Codex ETH payment executed as a fork-local transaction",
        outcome: "success",
        prov: F(forkAt, src, "fork-local-transaction"),
      },
      {
        id: "fork-btc",
        title: "Induced BTC payment simulated with eth_call",
        detail:
          "PolicyVault.pay reverts with custom error 0xa5afe0fe = VelocityCapExceeded(). No transaction is created.",
        outcome: "rejected",
        prov: F(forkAt, src),
      },
    ],
    drawer: {
      snapshots: [
        { label: "After Codex ETH (fork)", ...afterCodexEth },
        { label: "After simulated BTC (fork)", ...afterBtc },
      ],
      items: [
        { label: "Revert data", value: "0xa5afe0fe = VelocityCapExceeded()" },
        { label: "Fork block", value: "4,579,354 (state before the live run)" },
      ],
      prov: F(forkAt, src, "fork-rehearsal-output"),
    },
    limitations: [
      "These are fork-local transactions and an eth_call simulation on a local fork: not MCP payment attempts and not live Aevum transactions.",
    ],
  },
};

mkdirSync(OUT, { recursive: true });
for (const [name, f] of [
  ["aevum-replay.json", replay],
  ["aevum-fork.json", fork],
] as const) {
  parseDemoEvidence(f);
  writeFileSync(join(OUT, name), `${JSON.stringify(f, null, 2)}\n`);
  console.log(`wrote ${join(OUT, name)} (${f.section.tier})`);
}
