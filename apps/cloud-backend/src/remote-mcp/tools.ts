/**
 * The three read-only remote tools: list_services, get_budget, get_receipts. Adapted from the reviewed
 * Phase 1 chain-reads/server modules to the backend's existing per-vault EventIndexer (the same index the
 * Dashboard's /ops routes read). Nothing here imports the agent, journal, signer, keystore or Provider:
 * this module can neither sign nor pay. No tool accepts a vault, session or address; every input schema is
 * strict, so unknown keys are rejected.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EventIndexer } from "@proofmeter/ops-indexer";
import {
  DEMO_SERVICE_ID,
  DEMO_SERVICE_LABEL,
  type NetworkConfig,
  policyVaultAbi,
  serviceRegistryAbi,
} from "@proofmeter/shared";
import type { Address, Hex, PublicClient } from "viem";
import { z } from "zod";
import { RemoteError } from "./errors.js";

export const REMOTE_TOOLS = ["list_services", "get_budget", "get_receipts"] as const;
/** Upper bound on services read per request (each costs one eth_call; Workers subrequest budget). */
export const MAX_SERVICES = 10;
export const RECEIPTS_MAX_LIMIT = 50;

const LABELS: Record<string, string> = { [DEMO_SERVICE_ID.toLowerCase()]: DEMO_SERVICE_LABEL };
const fmt = (raw: bigint, decimals: number) => {
  const s = raw.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals) || "0"}.${s.slice(-decimals)}`;
};

export interface RemoteToolContext {
  client: PublicClient;
  /** Per-vault config (cfg.vault is the tenant's own vault, from the registry). */
  cfg: NetworkConfig;
  indexer: EventIndexer;
  /** The tenant's bound session, from the registry; never from the request. */
  session: Address;
  log?: (msg: string) => void;
}

function indexState(ix: EventIndexer) {
  const st = ix.status();
  return {
    status: st.status,
    indexedThroughBlock: st.checkpointBlock === null ? null : st.checkpointBlock.toString(),
    note: "Derived from the backend's confirmed event index; recent blocks may not be included yet.",
  };
}

async function readServices(c: RemoteToolContext) {
  if (c.indexer.status().status !== "ok") throw new RemoteError(503, "service_index_stale");
  // Service ids: every id named in this vault's SessionCreated allowlists, plus any ServiceRegistered seen
  // after the vault's deployment, from the vault's own confirmed index (bounded; no eth_getLogs scan).
  const ids = [
    ...new Set(
      [
        ...c.indexer
          .events("SessionCreated")
          .flatMap((e) => (Array.isArray(e.args.allowedServiceIds) ? e.args.allowedServiceIds : [])),
        ...c.indexer.events("ServiceRegistered").map((e) => e.args.serviceId),
      ]
        .map((x) => String(x ?? "").toLowerCase())
        .filter((x) => /^0x[0-9a-f]{64}$/.test(x)),
    ),
  ] as Hex[];
  if (ids.length > MAX_SERVICES) throw new RemoteError(503, "temporarily_unavailable", "too many services");
  const services = [];
  for (const id of ids) {
    const [provider, payee, price, version, active] = await c.client.readContract({
      address: c.cfg.registry,
      abi: serviceRegistryAbi,
      functionName: "getService",
      args: [id],
    });
    if (!active) continue;
    services.push({
      serviceId: id,
      label: LABELS[id] ?? null,
      provider,
      payee,
      priceRaw: price.toString(),
      price: `${fmt(price, c.cfg.tokenDecimals)} tUSD8`,
      version: Number(version),
    });
  }
  return services;
}

export async function readSession(client: PublicClient, cfg: NetworkConfig, session: Address) {
  const [s, block] = await Promise.all([
    client.readContract({
      address: cfg.vault,
      abi: policyVaultAbi,
      functionName: "getSession",
      args: [session],
    }),
    client.getBlock(),
  ]);
  return { ...s, expiry: BigInt(s.expiry), blockNumber: block.number ?? 0n, blockTimestamp: block.timestamp };
}

/** Per-request authorization against chain state: the bound session must exist, be live and unrevoked. */
export async function assertSessionActive(client: PublicClient, cfg: NetworkConfig, session: Address) {
  const s = await readSession(client, cfg, session);
  if (s.generation === 0n || s.revoked || s.blockTimestamp >= s.expiry)
    throw new RemoteError(403, "session_inactive");
  return s;
}

/** Session view only: no vault balance, Owner cap/spent, velocity or meter (reviewed D-1/D-2). */
async function getBudget(c: RemoteToolContext) {
  const s = await readSession(c.client, c.cfg, c.session);
  let allowedServices: Array<{ serviceId: Hex; name: string | null; priceRaw: string }> | null = null;
  try {
    allowedServices = [];
    for (const svc of await readServices(c)) {
      const ok = await c.client.readContract({
        address: c.cfg.vault,
        abi: policyVaultAbi,
        functionName: "isServiceAllowed",
        args: [c.session, svc.serviceId],
      });
      if (ok) allowedServices.push({ serviceId: svc.serviceId, name: svc.label, priceRaw: svc.priceRaw });
    }
  } catch (e) {
    if (!(e instanceof RemoteError) || e.status !== 503) throw e;
    allowedServices = null; // explicitly unavailable, never guessed
  }
  return {
    chainId: c.cfg.chainId,
    unit: `raw token units (${c.cfg.tokenDecimals} decimals)`,
    session: {
      address: c.session,
      generation: s.generation.toString(),
      perTxCapRaw: s.perTxCap.toString(),
      sessionCapRaw: s.sessionCap.toString(),
      sessionSpentRaw: s.spent.toString(),
      sessionRemainingRaw: (s.sessionCap > s.spent ? s.sessionCap - s.spent : 0n).toString(),
      expiry: Number(s.expiry),
      expired: s.generation > 0n && s.blockTimestamp >= s.expiry,
      revoked: s.revoked,
      exists: s.generation > 0n,
    },
    allowedServices,
    serviceIndex: indexState(c.indexer),
    readAtBlock: s.blockNumber.toString(),
  };
}

/** This session's indexed receipts, newest first (the vault's other sessions are never included). */
function getReceipts(c: RemoteToolContext, limit: number) {
  const st = c.indexer.status();
  if (st.status !== "ok") throw new RemoteError(503, "receipt_index_stale");
  const mine = c.indexer
    .receipts(100_000)
    .filter((r) => r.session.toLowerCase() === c.session.toLowerCase())
    .sort((a, b) =>
      a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber < b.blockNumber ? 1 : -1,
    );
  return {
    session: c.session,
    count: Math.min(limit, mine.length),
    total: mine.length,
    receipts: mine.slice(0, limit).map((r) => ({
      txHash: r.txHash,
      blockNumber: r.blockNumber.toString(),
      timestamp: r.timestamp,
      requestId: r.requestId,
      serviceId: r.serviceId,
      payee: r.payee,
      amountRaw: r.amountRaw.toString(),
      serviceVersion: r.serviceVersion,
      sessionGeneration: r.sessionGeneration.toString(),
    })),
    receiptIndex: indexState(c.indexer),
  };
}

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
function fail(e: unknown, log?: (m: string) => void) {
  const pub =
    e instanceof RemoteError ? { error: e.code, status: e.status } : { error: "internal_error", status: 500 };
  log?.(
    `tool error: ${e instanceof RemoteError ? (e.internal ?? e.code) : e instanceof Error ? e.message : String(e)}`,
  );
  return { ...json(pub), isError: true };
}

/** Per-request MCP server registering exactly REMOTE_TOOLS. */
export function createRemoteMcpServer(c: RemoteToolContext): McpServer {
  const server = new McpServer({ name: "proofmeter-remote", version: "0.4.0" });
  const tool = (
    name: string,
    title: string,
    description: string,
    input: z.ZodObject,
    run: (a: Record<string, unknown>) => unknown,
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema: input },
      async (a: Record<string, unknown>) => {
        try {
          return json(await run(a));
        } catch (e) {
          return fail(e, c.log);
        }
      },
    );
  tool(
    "list_services",
    "List paid services",
    "Active ServiceRegistry services this vault's sessions are configured for, with price, version and payee.",
    z.object({}).strict(),
    async () => ({ chainId: c.cfg.chainId, registry: c.cfg.registry, services: await readServices(c) }),
  );
  tool(
    "get_budget",
    "Get session budget",
    "This connection's own ProofMeter session: per-transaction cap, session cap, spent, remaining, expiry, revocation and allowed services. Owner-level and vault-wide figures are not exposed.",
    z.object({}).strict(),
    () => getBudget(c),
  );
  tool(
    "get_receipts",
    "Get receipts",
    "This session's on-chain payment receipts from the backend's confirmed event index, newest first.",
    z.object({ limit: z.number().int().min(1).max(RECEIPTS_MAX_LIMIT).optional() }).strict(),
    (a) => getReceipts(c, typeof a.limit === "number" ? a.limit : 20),
  );
  return server;
}
