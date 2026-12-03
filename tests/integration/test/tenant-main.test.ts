/**
 * M4 — main.ts tenant wiring: a real MCP stdio server (built dist) on a local Anvil with chain id 44005.
 * The tenant vault is the reviewer's own deployment of the committed build with the real Aevum token and
 * registry addresses. Startup must refuse a declared Owner that is not the vault's on-chain owner().
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AEVUM_POLICY_VAULT_INPUTS } from "@proofmeter/mcp-server";
import { chainFor } from "@proofmeter/shared";
import { type Anvil, artifact, startAnvil, writeEphemeralKeystore } from "@proofmeter/testkit";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  getAddress,
  http,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MCP_DIST = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../packages/mcp-server/dist/main.js",
);
let anvil: Anvil;
let dir: string;
let netJson: string;
let ks: ReturnType<typeof writeEphemeralKeystore>;
let vaultA: Address;
const ownerA = privateKeyToAccount(generatePrivateKey());
const ownerB = privateKeyToAccount(generatePrivateKey());

// one journal per session (the session binding refuses a second journal for the same session)
const env = (tenant: Record<string, string | undefined>) => ({
  PATH: process.env.PATH ?? "",
  HOME: dir,
  PROOFMETER_NETWORK_JSON: netJson,
  PROOFMETER_PROVIDER_URL: "http://127.0.0.1:1",
  PROOFMETER_RUNTIME: "codex",
  PROOFMETER_CAPABILITY: "owner_live",
  PROOFMETER_SESSION_ADDRESS: ks.address,
  PROOFMETER_SIGNER: "keystore",
  PROOFMETER_KEYSTORE_PATH: ks.keystorePath,
  PROOFMETER_KEYSTORE_PASSWORD_FILE: ks.passwordFile,
  PROOFMETER_ENABLE_LIVE_SIGNING: "44005",
  PROOFMETER_SESSION_REGISTRY_DIR: join(dir, "sessions"),
  PROOFMETER_DISAGREEMENT_DB: join(dir, "dis.sqlite"),
  MCP_DB: join(dir, "mcp.sqlite"),
  OPS_DB: join(dir, "ops.sqlite"),
  ...tenant,
});
/** Runs main.js and returns its exit code and stderr (refusals exit before serving). */
const runToExit = (tenant: Record<string, string | undefined>) =>
  new Promise<{ code: number | null; stderr: string }>((res) => {
    const p = spawn(process.execPath, [MCP_DIST], { env: env(tenant), stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const t = setTimeout(() => p.kill("SIGTERM"), 15_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      res({ code, stderr });
    });
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pm-tenant-main-"));
  ks = writeEphemeralKeystore(mkdtempSync(join(tmpdir(), "pm-tenant-ks-")));
  anvil = await startAnvil({ chainId: 44005 });
  const chain = chainFor({ chainId: 44005, name: "anvil-44005", rpcUrl: anvil.rpcUrl });
  const pub = createPublicClient({ chain, transport: http(anvil.rpcUrl) });
  await createTestClient({ chain, mode: "anvil", transport: http(anvil.rpcUrl) }).setBalance({
    address: ownerA.address,
    value: parseEther("10"),
  });
  const pv = artifact("PolicyVault.sol", "PolicyVault");
  const w = createWalletClient({ account: ownerA, chain, transport: http(anvil.rpcUrl) });
  const r = await pub.waitForTransactionReceipt({
    hash: await w.deployContract({
      abi: pv.abi,
      bytecode: pv.bytecode,
      args: [AEVUM_POLICY_VAULT_INPUTS.token, AEVUM_POLICY_VAULT_INPUTS.registry],
    }),
  });
  vaultA = getAddress(r.contractAddress as Address);
  netJson = join(dir, "net.json");
  writeFileSync(
    netJson,
    JSON.stringify({
      name: "anvil-44005",
      chainId: 44005,
      rpcUrl: anvil.rpcUrl,
      vault: AEVUM_POLICY_VAULT_INPUTS.vault,
      registry: AEVUM_POLICY_VAULT_INPUTS.registry,
      token: AEVUM_POLICY_VAULT_INPUTS.token,
      tokenDecimals: 6,
      deploymentBlock: "0",
    }),
  );
}, 120_000);
afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("M4 main.ts: tenant vault from the plugin descriptor, verified at startup", () => {
  it("the tenant's own vault + its real Owner: the MCP server starts and serves tools", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_DIST],
      env: env({ PROOFMETER_TENANT_VAULT: vaultA, PROOFMETER_TENANT_OWNER: ownerA.address }),
      stderr: "ignore",
    });
    const client = new Client({ name: "tenant-main", version: "0" });
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain("pay_and_call");
    await client.close();
  });
  it("declared Owner is not the vault's on-chain owner -> refuses to start", async () => {
    const r = await runToExit({ PROOFMETER_TENANT_VAULT: vaultA, PROOFMETER_TENANT_OWNER: ownerB.address });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/on-chain owner\(\) is not the declared tenant Owner/);
  });
  it("a vault address that is not a PolicyVault (no code) -> refuses to start", async () => {
    const r = await runToExit({
      PROOFMETER_TENANT_VAULT: ownerB.address,
      PROOFMETER_TENANT_OWNER: ownerA.address,
    });
    expect(r.code).not.toBe(0);
  });
  it("only one of vault/Owner, or vault == Owner -> refuses to start", async () => {
    for (const t of [
      { PROOFMETER_TENANT_VAULT: vaultA },
      { PROOFMETER_TENANT_OWNER: ownerA.address },
      { PROOFMETER_TENANT_VAULT: vaultA, PROOFMETER_TENANT_OWNER: vaultA },
    ]) {
      const r = await runToExit(t);
      expect(r.code, JSON.stringify(t)).not.toBe(0);
      expect(r.stderr).toMatch(/PROOFMETER_TENANT_|must all differ/);
    }
  });
});
