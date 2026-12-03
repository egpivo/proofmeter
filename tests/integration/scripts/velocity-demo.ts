/**
 * Local Anvil velocity demo (never Aevum). One process:
 *   - starts anvil on :8545 and deploys the scenario configuration (ownerCap 120,000, velocity cap 30,000,
 *     half-life 120 s, deposit 100,000, perTx 10,000, sessionCap 60,000, price 10,000);
 *   - Claude/Codex sessions are anvil's unlocked dev accounts #1/#2 (no key material in this process for them);
 *     the Owner is an ephemeral in-memory key used only for the scripted Owner actions;
 *   - serves the Provider API on :8402 and writes telemetry to .proofmeter/ops.sqlite;
 *   - runs the scenario, then keeps anvil and the provider running for the dashboard.
 * Modes:  (default) real clock, ~10 min to the rate spike   |   --fast  anvil time warps (run ops with PROOFMETER_CLOCK=chain)
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditStore, anvilUnlockedSigner, ProofMeterAgent } from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { policyVaultAbi } from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { deployFixture } from "@proofmeter/testkit";
import { type Address, createPublicClient, http } from "viem";
import { foundry } from "viem/chains";
import { runVelocityScenario, VELOCITY_SCENARIO_FIXTURE } from "../src/velocity-scenario.ts";

const fast = process.argv.includes("--fast");
const CLAUDE: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const CODEX: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const rpcUrl = "http://127.0.0.1:8545";
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.proofmeter");
for (const f of ["ops.sqlite", "ops.sqlite-wal", "ops.sqlite-shm", "provider-demo.sqlite", "indexer.sqlite"])
  rmSync(join(OUT, f), { force: true });
mkdirSync(OUT, { recursive: true });

const anvil = spawn("anvil", ["--port", "8545", "--chain-id", "31337", "--silent"], { stdio: "inherit" });
const client = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
for (let i = 0; ; i++) {
  try {
    await client.getChainId();
    break;
  } catch {
    if (i > 100) throw new Error("anvil did not start (is port 8545 free?)");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const fx = await deployFixture(rpcUrl, {
  ...VELOCITY_SCENARIO_FIXTURE,
  sessionAddresses: { claude: CLAUDE, codex: CODEX },
});
writeFileSync(
  join(OUT, "local-network.json"),
  JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }, null, 2),
);
writeFileSync(join(OUT, "local-labels.json"), JSON.stringify({ [CLAUDE]: "Claude", [CODEX]: "Codex" }));

const telemetry = new TelemetryStore(join(OUT, "ops.sqlite"));
const provider = buildProviderApp({
  cfg: fx.cfg,
  publicClient: fx.publicClient,
  serviceId: fx.serviceId,
  dbPath: join(OUT, "provider-demo.sqlite"),
  telemetry,
});
await provider.listen({ port: 8402, host: "127.0.0.1" });
const agent = (address: Address, runtime: string) =>
  new ProofMeterAgent({
    capability: "owner_live",
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    signer: anvilUnlockedSigner(address),
    runtime,
    providerUrl: "http://127.0.0.1:8402",
    audits: new AuditStore(join(OUT, `mcp-demo-${runtime}.sqlite`)),
    telemetry,
  });
const t0 = Date.now();
const log = (m: string) => console.log(`[+${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
console.log(`ready: anvil ${rpcUrl}, provider :8402, network ${join(OUT, "local-network.json")}
start the ops API now (see docs/DEMO_RUNBOOK.md)${fast ? " with PROOFMETER_CLOCK=chain" : ""}; mode: ${fast ? "fast (time warps)" : "real clock"}`);
const v = fx.cfg.vault;
await runVelocityScenario({
  claude: agent(CLAUDE, "claude"),
  codex: agent(CODEX, "codex"),
  wait: async (s) => {
    log(`waiting ${s}s${fast ? " (anvil time warp)" : ""}`);
    if (fast) await fx.increaseTime(s);
    else await new Promise((r) => setTimeout(r, s * 1000));
  },
  owner: {
    revoke: (s) => fx.write(fx.accounts.owner, v, policyVaultAbi, "revokeSession", [s]),
    renew: async (s) => {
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
  log,
  checkpoint: async (name) => log(`checkpoint: ${name} - check the dashboard`),
});
log("scenario complete; anvil and provider keep running. Ctrl-C to stop.");
process.on("SIGINT", async () => {
  await provider.close();
  anvil.kill();
  process.exit(0);
});
