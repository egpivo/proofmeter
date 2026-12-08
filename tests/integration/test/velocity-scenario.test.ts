import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditStore, injectedAccountSigner, ProofMeterAgent } from "@proofmeter/mcp-server";
import { buildOpsApi, EventIndexer } from "@proofmeter/ops-indexer";
import { buildProviderApp } from "@proofmeter/provider-api";
import {
  DEMO_SUMMARY_CONFIG,
  NO_BROADCAST_LABEL,
  type OpsSummaries,
  type OpsTimeline,
  type OpsVisuals,
  policyVaultAbi,
} from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runVelocityScenario, VELOCITY_SCENARIO_FIXTURE } from "../src/velocity-scenario.js";

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let provider: FastifyInstance;
let telemetry: TelemetryStore;
let indexer: EventIndexer;
let ops: FastifyInstance;
const EXPLORER = "https://explorer.example";
const snaps: Record<string, { visuals: OpsVisuals; timeline: OpsTimeline; summaries: OpsSummaries }> = {};
let result: Awaited<ReturnType<typeof runVelocityScenario>>;

async function snapshot() {
  await indexer.sync();
  const get = async <T>(url: string) => (await ops.inject({ method: "GET", url })).json() as T;
  return {
    visuals: await get<OpsVisuals>("/ops/visuals"),
    timeline: await get<OpsTimeline>("/ops/timeline"),
    summaries: await get<OpsSummaries>("/ops/summaries"),
  };
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, VELOCITY_SCENARIO_FIXTURE);
  dir = mkdtempSync(join(tmpdir(), "proofmeter-vel-"));
  telemetry = new TelemetryStore(join(dir, "ops.sqlite"));
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    telemetry,
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  const providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  const cfg = { ...fx.cfg, explorerUrl: EXPLORER };
  indexer = new EventIndexer(cfg, fx.publicClient, join(dir, "idx.sqlite"));
  ops = buildOpsApi({
    cfg,
    publicClient: fx.publicClient,
    indexer,
    attempts: () => telemetry.list(),
    labels: { [fx.accounts.claude.address]: "Claude", [fx.accounts.codex.address]: "Codex" },
    summaryConfig: DEMO_SUMMARY_CONFIG,
    // chain clock: the latest block counts as past (windows are half-open [start, now))
    now: async () => Number((await fx.publicClient.getBlock({ blockTag: "latest" })).timestamp) + 1,
  });
  const agent = (acct: (typeof fx.accounts)["claude"], runtime: string) =>
    new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer: injectedAccountSigner(acct),
      runtime,
      providerUrl,
      audits: new AuditStore(join(dir, `mcp-${runtime}.sqlite`)),
      telemetry,
    });
  const v = fx.cfg.vault;
  result = await runVelocityScenario({
    claude: agent(fx.accounts.claude, "claude"),
    codex: agent(fx.accounts.codex, "codex"),
    wait: (s) => fx.increaseTime(s),
    owner: {
      revoke: (s: Address) => fx.write(fx.accounts.owner, v, policyVaultAbi, "revokeSession", [s]),
      renew: async (s: Address) => {
        await fx.write(fx.accounts.owner, v, policyVaultAbi, "revokeSession", [s]);
        const now = (await fx.publicClient.getBlock()).timestamp;
        await fx.write(fx.accounts.owner, v, policyVaultAbi, "createSession", [
          s,
          10_000n,
          60_000n,
          now + 86_400n,
          [fx.serviceId],
        ]);
      },
    },
    log: () => {},
    checkpoint: async (name) => {
      snaps[name] = await snapshot();
    },
  });
}, 300_000);

afterAll(async () => {
  await ops?.close();
  await provider?.close();
  indexer?.close();
  telemetry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("velocity scenario on anvil (demo summary config)", () => {
  it("Codex rate-spike summary reaches 3x with a sufficient baseline", () => {
    const items = snaps.spike?.summaries.items ?? [];
    expect(items.find((i) => i.code === "rate_spike" && i.subject === "Codex")?.text).toBe(
      "Codex spent 3x its baseline rate in 5 minutes.",
    );
    expect(
      items.find((i) => i.subject === "Claude" && i.code === "rate_insufficient_baseline"),
    ).toBeDefined();
    expect(snaps.spike?.summaries.rules).toMatchObject({ windowSec: 300, baselineSec: 900 });
  });

  it("gauge turns red on VelocityCapExceeded with amount and reason, from telemetry", () => {
    const vel = snaps.spike?.visuals.velocity;
    expect(vel?.status).toBe("blocked");
    expect(vel?.activeBlock).toMatchObject({
      runtime: "Claude",
      amountRaw: "10000",
      reason: "VelocityCapExceeded",
      stage: "simulation",
      source: "offchain-telemetry",
    });
    expect(vel?.source).toBe("onchain");
    expect(vel?.projection.source).toBe("derived");
    expect(vel?.projection.label).toContain("assuming no new payments");
    const pts = vel?.projection.points ?? [];
    expect(pts[0]?.tSec).toBe(0);
    for (let i = 1; i < pts.length; i++)
      expect(pts[i]?.accumulatorRaw).toBeLessThan(pts[i - 1]?.accumulatorRaw ?? Number.POSITIVE_INFINITY);
    const halfIdx = pts.findIndex((p) => p.tSec === 120);
    expect(pts[halfIdx]?.accumulatorRaw).toBeCloseTo((pts[0]?.accumulatorRaw ?? 0) / 2, 6);
  });

  it("MCP returns a structured meter; waiting estimatedRetryAfterSec lets the retry succeed", () => {
    const m = result.blocked.meter;
    expect(m).toMatchObject({ velocityCapRaw: "30000", halfLifeSec: 120, forAmountRaw: "10000" });
    expect(m?.estimatedRetryAfterSec).toBeGreaterThan(0);
    expect(m?.estimateNote).toContain("estimate");
    expect(Number(m?.accumulatorRaw)).toBeGreaterThan(20_000);
    expect(m?.remainingSessionBudgetRaw).toBe("50000"); // Claude: 60,000 cap - 10,000
    expect(m?.remainingOwnerBudgetRaw).toBe("50000"); // 120,000 - 70,000
    expect(result.retry.agentVerification.status).toBe("verified");
  });

  it("the warning clears after the runtime's next successful payment; the block stays in the timeline", () => {
    expect(snaps.recovered?.visuals.velocity.status).toBe("ok");
    expect(snaps.recovered?.visuals.velocity.activeBlock).toBeNull();
    const entries = snaps.final?.timeline.entries ?? [];
    const blocked = entries.filter((e) => e.outcome === "blocked" && e.reason === "VelocityCapExceeded");
    expect(blocked).toHaveLength(1);
    expect(
      entries.some(
        (e) => e.source === "derived" && /Claude|claude/.test(e.text) && e.text.includes("velocity recovery"),
      ),
    ).toBe(true);
  });

  it("timeline provenance and explorer links", () => {
    const entries = snaps.final?.timeline.entries ?? [];
    const ts = entries.map((e) => e.ts);
    expect([...ts].sort((a, b) => a - b)).toEqual(ts); // chronological
    for (const e of entries) {
      if (e.type === "payment" || e.type === "revocation") {
        expect(e.source).toBe("onchain");
        expect(e.txHash).toMatch(/^0x[0-9a-f]{64}$/);
        expect(e.link).toEqual({
          url: `${EXPLORER}/tx/${e.txHash}`,
          label: "View transaction",
          kind: "transaction",
        });
      }
      if (e.type === "attempt") {
        expect(e.source).toBe("offchain-telemetry");
        expect(e.outcome).not.toBe("success"); // successes come from the chain, not telemetry
        if (!e.txHash)
          expect(e.link).toEqual({
            url: `${EXPLORER}/address/${fx.cfg.vault}`,
            label: NO_BROADCAST_LABEL,
            kind: "vault-address",
          });
      }
      if (e.type === "annotation") {
        expect(e.source).toBe("derived");
        expect(e.txHash).toBeNull();
      }
    }
    // every on-chain tx hash in the timeline is a real, successful transaction from the indexer
    const real = new Set(indexer.receipts().map((r) => r.txHash.toLowerCase()));
    for (const e of entries.filter((x) => x.type === "payment"))
      expect(real.has(String(e.txHash))).toBe(true);
    expect(entries.filter((e) => e.type === "payment")).toHaveLength(9);
    expect(entries.filter((e) => e.type === "revocation").map((e) => e.runtime)).toEqual(["Claude", "Codex"]);
    // Attributed to the exact paying session key (both keys shown), never to the revoked session.
    const continued =
      /^Codex session 0x[0-9a-f]{6}…[0-9a-f]{6} made 1 payment after a different session, Claude session 0x[0-9a-f]{6}…[0-9a-f]{6}, was revoked$/i;
    expect(entries.some((e) => e.source === "derived" && continued.test(e.text))).toBe(true);
    // Claude's retry was mined before the Codex renewal in the same second: it must not be called "after" it.
    expect(
      entries.some((e) => e.text.startsWith("Claude session") && /after a different session/.test(e.text)),
    ).toBe(false);
    expect(entries.filter((e) => e.type === "annotation").map((e) => e.text)).toEqual([
      expect.stringMatching(/^Claude retry succeeded after velocity recovery \(\d+s after the block\)$/),
      expect.stringMatching(continued),
    ]);
  });

  it("budget bar aggregates across generations and reconciles with ownerSpent", () => {
    const b = snaps.final?.visuals.budget;
    expect(b?.ownerCapRaw).toBe("120000");
    expect(b?.ownerSpentRaw).toBe("90000");
    expect(b?.remainingRaw).toBe("30000");
    expect(b?.segments.map((s) => [s.runtime, s.amountRaw, s.generations.length])).toEqual([
      ["Claude", "20000", 1],
      ["Codex", "70000", 2], // 60,000 in generation 1 + 10,000 in generation 2
    ]);
    expect(b?.reconciliation).toMatchObject({ status: "reconciled", source: "derived" });
  });
});
