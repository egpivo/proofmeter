#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  AEVUM_CHAIN_ID,
  AEVUM_TESTNET,
  assertPinnedAevumConfig,
  chainFor,
  type NetworkConfig,
  policyVaultAbi,
} from "@proofmeter/shared";
import { DisagreementLedger, TelemetryStore } from "@proofmeter/shared/node";
import {
  type Address,
  createPublicClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  type PublicClient,
} from "viem";
import { ProofMeterAgent } from "./agent.js";
import { AuditStore } from "./audit-store.js";
import {
  assertSignerCapabilityConsistency,
  maxSignaturesFromEnv,
  type ProofmeterCapability,
  usesPaymentJournal,
} from "./capability.js";
import { keystoreSessionSigner } from "./keystore-signer.js";
import { bindSessionDatabase } from "./session-binding.js";
import { anvilUnlockedSigner, readOnlyPluginSigner, type SessionSigner } from "./signer.js";
import {
  AEVUM_POLICY_VAULT_EXPECTATION,
  createLiveSigningBoundary,
  type TenantVaultIdentity,
  tenantPolicyVaultExpectation,
} from "./signing-boundary.js";

/** Never usable as a session signer: the Aevum Owner and the mainnet-linked funding faucet. */
const FORBIDDEN_SIGNERS: Address[] = [
  "0x2C58AfB04FD526618F06006C39EE5923b546C716",
  "0x3dCe28873Fe151475D01522BA242C0859800d8aE",
];

/**
 * MCP stdio server for ONE runtime. Configuration (no secrets, by design):
 *   PROOFMETER_RUNTIME          "claude" | "codex" (label used in telemetry)
 *   PROOFMETER_SESSION_ADDRESS  public address of this runtime's session key
 *   PROOFMETER_NETWORK_JSON     NetworkConfig JSON path (defaults to Aevum Testnet, read-only)
 *   PROOFMETER_PROVIDER_URL     Provider API base URL (default http://127.0.0.1:8402)
 *   PROOFMETER_CAPABILITY       plugin_readonly | plugin_session | owner_live (execution policy;
 *                               not inferred from RUNTIME or SIGNER). REQUIRED: unset, empty or
 *                               unknown values refuse to start (no owner_live fallback).
 *                               plugin_session is Codex-only and requires the keystore session signer
 *                               plus the Aevum live-signing opt-in. Unknown values fail closed.
 *   MCP_DB / OPS_DB             SQLite paths. Every process of one session key MUST use the same MCP_DB:
 *                               the payment journal and session lease live there. Enforced at startup via
 *                               PROOFMETER_SESSION_REGISTRY_DIR (default ~/.proofmeter/sessions).
 *   PROOFMETER_DISAGREEMENT_DB  H6 disagreement ledger, a SEPARATE database from MCP_DB
 *                               (default: disagreements-<runtime>.sqlite next to MCP_DB).
 * Signing (PROOFMETER_SIGNER):
 *   anvil-unlocked (default)    anvil dev accounts via eth_sendTransaction, chain 31337 only
 *   readonly                    plugin ordinary mode: no sign or broadcast on any chain
 *   keystore                    one Agent Session Key from an encrypted V3 keystore:
 *     PROOFMETER_KEYSTORE_PATH          absolute path, outside the repository, mode 600
 *     PROOFMETER_KEYSTORE_PASSWORD_FILE absolute path, outside the repository, mode 600
 *     PROOFMETER_MAX_PAYMENT_RAW        signer-side per-payment ceiling (default 10000)
 *     PROOFMETER_MAX_SIGNATURES_PER_PROCESS  optional fuse: payment signatures allowed in this process
 *     PROOFMETER_MAX_FEE_WEI            gas x price ceiling per payment (default 2e15)
 *     PROOFMETER_ENABLE_LIVE_SIGNING    must be "44005" to sign on Aevum; unset = refuse (default)
 *   On Aevum every signature additionally passes the H2 signing boundary (signing-boundary.ts): fresh
 *   eth_chainId, tx chainId, vault pinned to deployments/aevum-testnet.json, eth_getCode identity and
 *   PROOFMETER_SESSION_ADDRESS as the only acceptable signer.
 * There is no private-key or password environment variable. Only file paths are configured, and the
 * keystore signer signs nothing but tier-0 PolicyVault.pay on the configured chain and vault.
 */
async function main() {
  const runtime = process.env.PROOFMETER_RUNTIME ?? "unknown";
  const addr = process.env.PROOFMETER_SESSION_ADDRESS;
  if (!addr || !isAddress(addr)) throw new Error("PROOFMETER_SESSION_ADDRESS must be a public address");
  const capability = assertSignerCapabilityConsistency(
    process.env.PROOFMETER_SIGNER,
    process.env.PROOFMETER_CAPABILITY,
    runtime,
  );
  const pluginSession = capability === "plugin_session";
  // Plugin-managed capabilities never mkdir ~/.proofmeter paths or create session bindings.
  const pluginManaged = isPluginManaged(capability);
  const cfgPath = process.env.PROOFMETER_NETWORK_JSON;
  const baseCfg: NetworkConfig = cfgPath
    ? (() => {
        const j = JSON.parse(readFileSync(cfgPath, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  // Multi-tenant (Model A): the reviewer's own vault, from their Plugin Data session.json only (plugin-env
  // strips these variables from the outside environment). Only the vault changes; token, registry and
  // chain stay those of the network config, and H2 re-verifies the vault identity before every signature.
  const tenant = tenantVaultFromEnv(process.env);
  const cfg: NetworkConfig = tenant ? { ...baseCfg, vault: tenant.vault } : baseCfg;
  // Aevum: token, registry and decimals must be the pinned deployment's (quote/preflight/verification read them)
  assertPinnedAevumConfig(cfg);
  if (pluginSession) {
    if (
      cfg.chainId !== AEVUM_CHAIN_ID ||
      process.env.PROOFMETER_ENABLE_LIVE_SIGNING !== String(AEVUM_CHAIN_ID)
    ) {
      throw new Error(
        "proofmeter plugin: plugin_session requires Aevum chain 44005 and PROOFMETER_ENABLE_LIVE_SIGNING=44005",
      );
    }
    if (!process.env.PLUGIN_ROOT || !isAbsolute(process.env.PLUGIN_ROOT)) {
      throw new Error("proofmeter plugin: Codex PLUGIN_ROOT must be an absolute path");
    }
  }
  const mcpDb = process.env.MCP_DB ?? `.proofmeter/mcp-${runtime}.sqlite`;
  const opsDb = process.env.OPS_DB ?? ".proofmeter/ops.sqlite";
  const ledgerDb =
    process.env.PROOFMETER_DISAGREEMENT_DB ?? join(dirname(mcpDb), `disagreements-${runtime}.sqlite`);
  if (!pluginManaged) {
    for (const p of [mcpDb, opsDb, ledgerDb]) {
      const d = dirname(p);
      if (!existsSync(d)) mkdirSync(d, { recursive: true });
    }
  } else {
    const paths = pluginSession ? [mcpDb, opsDb, ledgerDb] : [mcpDb];
    for (const p of paths) {
      const d = dirname(p);
      if (!existsSync(d)) {
        throw new Error(
          `proofmeter plugin: directory ${d} must already exist (plugin will not create ~/.proofmeter paths)`,
        );
      }
    }
    if (pluginSession && !existsSync(mcpDb)) {
      throw new Error(
        `proofmeter plugin: canonical M2 Codex journal is missing at ${mcpDb}; refusing to create a new payment journal`,
      );
    }
  }
  // fail closed: a second journal for the same session would bypass the session payment lease
  bindSessionDatabase(
    process.env.PROOFMETER_SESSION_REGISTRY_DIR ?? join(homedir(), ".proofmeter", "sessions"),
    addr,
    mcpDb,
    { createIfMissing: !pluginManaged },
  );
  const publicClient = createPublicClient({
    chain: chainFor(cfg),
    transport: http(cfg.rpcUrl),
  }) as PublicClient;
  const signer = await buildSigner(cfg, publicClient, addr as Address, capability, tenant);
  const providerUrl = process.env.PROOFMETER_PROVIDER_URL ?? "http://127.0.0.1:8402";
  let agent: ProofMeterAgent;
  switch (capability) {
    case "plugin_readonly":
      agent = new ProofMeterAgent({
        cfg,
        publicClient,
        signer,
        runtime,
        providerUrl,
        capability,
        mcpDbPath: mcpDb,
      });
      break;
    case "plugin_session":
    case "owner_live":
      agent = new ProofMeterAgent({
        cfg,
        publicClient,
        signer,
        runtime,
        providerUrl,
        capability,
        audits: new AuditStore(mcpDb),
        telemetry: new TelemetryStore(opsDb),
        disagreements: new DisagreementLedger(ledgerDb, { mustNotAlias: [mcpDb, opsDb] }),
        ...maxSignaturesFromEnv(process.env.PROOFMETER_MAX_SIGNATURES_PER_PROCESS),
        // P1: hosted (multi-tenant) payments ask the Provider whether Owner approval is required. The server
        // decides (default off: autonomous within the vault's on-chain limits); no local switch skips it.
        ...(tenant ? { checkServerApproval: true } : {}),
      });
      break;
    default:
      throw new Error(`unsupported ProofMeter capability ${String(capability satisfies never)}`);
  }
  if (usesPaymentJournal(capability)) {
    // Reconcile any payment left unresolved by a previous process (never signs or broadcasts).
    try {
      const open = await agent.reconcilePending();
      if (open.length > 0)
        console.error(`${open.length} payment(s) still unresolved; new payments are held until reconciled`);
    } catch (e) {
      console.error(
        `startup reconciliation unavailable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
      );
    }
  }
  const { createMcpServer } = await import("./tools.js");
  await createMcpServer(agent).connect(new StdioServerTransport());
}

function isPluginManaged(capability: ProofmeterCapability): boolean {
  switch (capability) {
    case "plugin_readonly":
    case "plugin_session":
      return true;
    case "owner_live":
      return false;
    default:
      throw new Error(`unsupported ProofMeter capability ${String(capability satisfies never)}`);
  }
}

/** Both or neither; distinct addresses; never the session itself. */
function tenantVaultFromEnv(env: NodeJS.ProcessEnv): TenantVaultIdentity | undefined {
  const vault = env.PROOFMETER_TENANT_VAULT;
  const owner = env.PROOFMETER_TENANT_OWNER;
  if (vault === undefined && owner === undefined) return undefined;
  if (!vault || !owner || !isAddress(vault) || !isAddress(owner))
    throw new Error("PROOFMETER_TENANT_VAULT and PROOFMETER_TENANT_OWNER must both be public addresses");
  const session = env.PROOFMETER_SESSION_ADDRESS ?? "";
  if (
    isAddressEqual(vault, owner) ||
    (isAddress(session) && (isAddressEqual(session, vault) || isAddressEqual(session, owner)))
  )
    throw new Error("tenant vault, tenant owner and session address must all differ");
  return { vault: getAddress(vault), owner: getAddress(owner) };
}

async function buildSigner(
  cfg: NetworkConfig,
  client: PublicClient,
  addr: Address,
  capability: ProofmeterCapability,
  tenant?: TenantVaultIdentity,
): Promise<SessionSigner> {
  const mode = process.env.PROOFMETER_SIGNER ?? "anvil-unlocked";
  if (mode === "readonly") return readOnlyPluginSigner(addr);
  if (mode === "anvil-unlocked") return anvilUnlockedSigner(addr);
  if (mode !== "keystore") throw new Error(`unknown PROOFMETER_SIGNER ${mode}`);
  const keystorePath = process.env.PROOFMETER_KEYSTORE_PATH;
  const passwordFile = process.env.PROOFMETER_KEYSTORE_PASSWORD_FILE;
  if (!keystorePath || !passwordFile)
    throw new Error("keystore signer needs PROOFMETER_KEYSTORE_PATH and PROOFMETER_KEYSTORE_PASSWORD_FILE");
  const vaultOwner = await client.readContract({
    address: cfg.vault,
    abi: policyVaultAbi,
    functionName: "owner",
  });
  const live = process.env.PROOFMETER_ENABLE_LIVE_SIGNING;
  // H2: on Aevum every signature passes the live signing boundary. The vault is pinned to the committed
  // deployment record; a network config naming any other vault is refused here.
  let liveBoundary: ReturnType<typeof createLiveSigningBoundary> | undefined;
  // Multi-tenant: the declared Owner must be the vault's on-chain owner (H2 re-checks the immutable per signature).
  if (tenant && !isAddressEqual(vaultOwner, tenant.owner))
    throw new Error("tenant vault's on-chain owner() is not the declared tenant Owner; refusing to start");
  if (cfg.chainId === AEVUM_CHAIN_ID) {
    const expectation = tenant ? tenantPolicyVaultExpectation(tenant) : AEVUM_POLICY_VAULT_EXPECTATION;
    if (!isAddressEqual(cfg.vault, expectation.address))
      throw new Error(
        tenant
          ? "configured vault is not the tenant vault"
          : "configured vault is not the PolicyVault pinned by deployments/aevum-testnet.json",
      );
    // dedicated client: no retries, no caching; every request is a fresh RPC call
    const rpc = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl, { retryCount: 0 }) });
    liveBoundary = createLiveSigningBoundary({
      rpc: { request: (a) => rpc.request(a as never) },
      expectedSigner: addr,
      expectation,
    });
  }
  return keystoreSessionSigner({
    ...(liveBoundary ? { liveBoundary } : {}),
    keystorePath,
    passwordFile,
    expectedAddress: addr,
    forbiddenAddresses: [...FORBIDDEN_SIGNERS, vaultOwner],
    forbiddenDirs: capability === "plugin_session" ? [process.env.PLUGIN_ROOT as string] : [process.cwd()],
    policy: {
      chainId: cfg.chainId,
      vault: cfg.vault,
      maxAmountRaw: BigInt(process.env.PROOFMETER_MAX_PAYMENT_RAW ?? "10000"),
      maxFeeWei: BigInt(process.env.PROOFMETER_MAX_FEE_WEI ?? "2000000000000000"),
      ...(live === String(AEVUM_CHAIN_ID) ? { liveSigningEnabledFor: AEVUM_CHAIN_ID } : {}),
    },
  });
}

main().catch((e) => {
  // stderr only; stdout is the MCP channel
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
