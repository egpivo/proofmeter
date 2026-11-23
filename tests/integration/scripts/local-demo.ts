/**
 * Local reproduction environment (anvil only, never Aevum):
 *   1. starts anvil on 127.0.0.1:8545 (chain 31337),
 *   2. deploys mock tUSD8 + ServiceRegistry + PolicyVault with fresh ephemeral Owner/provider/payee keys,
 *   3. creates Claude and Codex sessions for anvil's *unlocked* dev accounts #1 and #2, so the MCP server
 *      can sign with eth_sendTransaction and holds no key material,
 *   4. writes .proofmeter/local-network.json and .proofmeter/local-labels.json, then keeps anvil running.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deployFixture } from "@proofmeter/testkit";
import { createPublicClient, http } from "viem";
import { foundry } from "viem/chains";

const CLAUDE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // anvil dev account #1 (unlocked, public)
const CODEX = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // anvil dev account #2 (unlocked, public)
const rpcUrl = "http://127.0.0.1:8545";
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.proofmeter");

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
const fx = await deployFixture(rpcUrl, { sessionAddresses: { claude: CLAUDE, codex: CODEX } });
mkdirSync(OUT, { recursive: true });
writeFileSync(
  `${OUT}/local-network.json`,
  JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }, null, 2),
);
writeFileSync(`${OUT}/local-labels.json`, JSON.stringify({ [CLAUDE]: "Claude", [CODEX]: "Codex" }));
console.log(`anvil ready at ${rpcUrl}
vault    ${fx.cfg.vault}
registry ${fx.cfg.registry}
token    ${fx.cfg.token}
owner    ${fx.accounts.owner.address} (ephemeral; key exists only in this process)
claude   ${CLAUDE}
codex    ${CODEX}
wrote ${OUT}/local-network.json and local-labels.json. Ctrl-C to stop.`);
process.on("SIGINT", () => {
  anvil.kill();
  process.exit(0);
});
