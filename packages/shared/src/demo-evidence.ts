/**
 * DEMO-ONLY evidence format for the presentation views of the Dashboard. It is not part of production
 * telemetry, the ops API or any contract interface. One file describes exactly ONE evidence tier; financial
 * states of different tiers (different chains) are never combined in a single file or view.
 * Every event, session card and drawer carries its own provenance; there is no global tier field to inherit.
 */
export type EvidenceTier = "LIVE_AEVUM_RECORDED" | "LOCAL_ANVIL" | "AEVUM_FORK";

export type EvidenceOrigin =
  | "scripted-mcp-client" // live Claude payment: scripted MCP client (purchase:claude), not an LLM
  | "codex-desktop-llm-thread" // recorded Codex Desktop LLM thread
  | "provider-api" // the Provider's HTTP response
  | "scripted-test-client" // local test code driving a ProofMeterAgent
  | "scripted-adversarial-client" // local scripted client issuing the adversarial request (not an LLM)
  | "policy-vault-contract" // PolicyVault decision (simulation / contract)
  | "recorded-aevum-state" // preserved Aevum chain-state records (snapshots, final on-chain state)
  | "fork-eth-call" // eth_call simulation against a local fork of Aevum state (never a transaction)
  | "fork-local-transaction" // transaction executed on the local Anvil fork only (never sent to Aevum)
  | "fork-rehearsal-output"; // combined state output of the fork rehearsal script

export interface Provenance {
  tier: EvidenceTier;
  origin: EvidenceOrigin;
  /** ISO-8601 time of the recorded fact (not of when the file was generated). */
  timestamp: string;
  /** Where the fact comes from (preserved file or test output), without secrets. */
  evidenceSource: string;
}

export type EventOutcome = "success" | "rejected" | "info";

export interface DemoEvent {
  id: string;
  title: string;
  detail?: string;
  outcome: EventOutcome;
  session?: "claude" | "codex";
  prov: Provenance;
}

export interface SessionCard {
  key: "claude" | "codex";
  title: string;
  /** Human description of who/what acted, e.g. "Scripted MCP client (not an LLM)". */
  actor: string;
  address: string;
  budget: { perTxRaw: string; capRaw: string; spentRaw: string; decimals: number; symbol: string };
  receipt?: { txHash: string; blockNumber?: string; amountRaw: string };
  prov: Provenance;
}

export interface StateSnapshot {
  label: string;
  ownerSpentRaw: string;
  vaultBalanceRaw: string;
  codexSpentRaw?: string;
  codexNonce?: number;
  at?: string;
}

export interface EvidenceDrawer {
  counters?: {
    refused: { signTransaction: number; eth_sendRawTransaction: number; eth_sendTransaction: number };
    control: { signTransaction: number; eth_sendRawTransaction: number };
  };
  snapshots: StateSnapshot[];
  items: Array<{ label: string; value: string }>;
  prov: Provenance;
}

export interface DemoSection {
  tier: EvidenceTier;
  /** Persistent banner text; must match the tier (checked by parseDemoEvidence). */
  banner: string;
  subtitle: string;
  sessions: SessionCard[];
  sequence: DemoEvent[];
  drawer: EvidenceDrawer;
  limitations: string[];
}

export interface DemoEvidenceFile {
  schema: "proofmeter.demo-evidence/v1";
  generatedAt: string;
  section: DemoSection;
}

export const TIER_BANNER: Record<EvidenceTier, string> = {
  LIVE_AEVUM_RECORDED: "LIVE AEVUM — RECORDED EVIDENCE — DECEMBER 1, 2026",
  LOCAL_ANVIL: "LOCAL ANVIL — DETERMINISTIC ADVERSARIAL TEST — NOT LIVE AEVUM",
  AEVUM_FORK: "AEVUM FORK — CONTRACT-LEVEL REHEARSAL — NOT A LIVE TRANSACTION",
};

/**
 * Evidence-origin CATEGORY shown to viewers: who or what produced the fact. It is deliberately separate
 * from the TIER (where it executed: recorded live Aevum, local Anvil or an Aevum fork); the view shows
 * both, side by side, and never merges them.
 */
export type OriginCategory =
  | "Live agent decision"
  | "Scripted MCP client"
  | "Scripted test client"
  | "Contract-level fork call"
  | "Provider response"
  | "Contract simulation (local Anvil)"
  | "Contract decision"
  | "Recorded Aevum state";

export function originCategory(p: Pick<Provenance, "origin" | "tier">): OriginCategory {
  switch (p.origin) {
    case "codex-desktop-llm-thread":
      return "Live agent decision"; // only origin backed by a recorded LLM thread
    case "scripted-mcp-client":
      // Claude's Aevum payment: a real payment, but driven by a script, never an LLM conversation
      return "Scripted MCP client";
    case "scripted-test-client":
    case "scripted-adversarial-client":
      return "Scripted test client";
    case "fork-eth-call":
    case "fork-local-transaction":
    case "fork-rehearsal-output":
      return "Contract-level fork call";
    case "provider-api":
      return "Provider response";
    case "policy-vault-contract":
      return p.tier === "LOCAL_ANVIL" ? "Contract simulation (local Anvil)" : "Contract decision";
    case "recorded-aevum-state":
      return "Recorded Aevum state"; // chain-state records, never a Provider response
    default:
      throw new Error(`unknown evidence origin ${String(p.origin satisfies never)}`);
  }
}

const LLM_ORIGINS: EvidenceOrigin[] = ["codex-desktop-llm-thread"];

function checkProv(p: Provenance | undefined, tier: EvidenceTier, where: string, errs: string[]) {
  if (!p) return void errs.push(`${where}: missing provenance`);
  for (const k of ["tier", "origin", "timestamp", "evidenceSource"] as const)
    if (!p[k]) errs.push(`${where}: provenance.${k} missing`);
  if (p.tier !== tier) errs.push(`${where}: provenance tier ${p.tier} differs from section tier ${tier}`);
  if (Number.isNaN(Date.parse(p.timestamp))) errs.push(`${where}: provenance.timestamp is not a date`);
}

/** Throws unless the file is internally consistent: per-item provenance, tier-matching banner, no LLM label on scripts. */
export function parseDemoEvidence(raw: unknown): DemoEvidenceFile {
  const f = raw as DemoEvidenceFile;
  const errs: string[] = [];
  if (f?.schema !== "proofmeter.demo-evidence/v1" || !f.section) throw new Error("not a demo evidence file");
  const s = f.section;
  if (!TIER_BANNER[s.tier]) errs.push(`unknown tier ${s.tier}`);
  else if (s.banner !== TIER_BANNER[s.tier]) errs.push(`banner does not match tier ${s.tier}`);
  for (const e of s.sequence) {
    checkProv(e.prov, s.tier, `event ${e.id}`, errs);
    if (e.prov && LLM_ORIGINS.includes(e.prov.origin) && s.tier !== "LIVE_AEVUM_RECORDED")
      errs.push(`event ${e.id}: LLM origin outside the recorded live tier`);
    if (e.prov?.origin === "recorded-aevum-state" && s.tier !== "LIVE_AEVUM_RECORDED")
      errs.push(`event ${e.id}: recorded Aevum state outside the recorded live tier`);
  }
  for (const c of s.sessions) {
    checkProv(c.prov, s.tier, `session ${c.key}`, errs);
    if (c.key === "claude" && c.prov && LLM_ORIGINS.includes(c.prov.origin))
      errs.push("session claude: must not be labelled as an LLM origin");
  }
  checkProv(s.drawer?.prov, s.tier, "drawer", errs);
  if (s.drawer?.prov?.origin === "recorded-aevum-state" && s.tier !== "LIVE_AEVUM_RECORDED")
    errs.push("drawer: recorded Aevum state outside the recorded live tier");
  if (errs.length) throw new Error(`invalid demo evidence: ${errs.join("; ")}`);
  return f;
}
