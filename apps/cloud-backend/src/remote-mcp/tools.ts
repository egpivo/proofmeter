/**
 * The three read-only remote tools: list_services, get_budget, get_receipts. Adapted from the reviewed
 * Phase 1 chain-reads/server modules to the backend's existing per-vault EventIndexer (the same index the
 * Dashboard's /ops routes read). Nothing here imports the agent, journal, signer, keystore or Provider:
 * this module can neither sign nor pay. No tool accepts a vault, session or address; every input schema is
 * strict, so unknown keys are rejected.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PaymentRefused } from "@proofmeter/mcp-server";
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
import type { HostedPaymentPort } from "./payments.js";

export const REMOTE_TOOLS = ["list_services", "get_budget", "get_receipts"] as const;
/** Registered only for a token with proofmeter.pay bound to an active hosted (Claude) session. */
export const REMOTE_PAY_TOOLS = ["pay_and_call", "recover_payment"] as const;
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
  /**
   * Present only when the token carries proofmeter.pay AND the bound session is the tenant's active
   * hosted Claude session. Absent: the pay tools do not exist on this connection.
   */
  pay?: () => Promise<HostedPaymentPort>;
  /**
   * The session is payable but the token lacks proofmeter.pay: the payment tools are LISTED (so the host can
   * offer them and step up), but every call is refused with insufficient_scope. The handler already answers
   * such calls with HTTP 403 before they reach here; this is defence in depth. Nothing can sign.
   */
  payStepUp?: boolean;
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

/**
 * MCP tool annotations (hints for the host's permission UI; never a security boundary here). Read tools are
 * read-only. pay_and_call irreversibly spends from the vault: destructive, not idempotent, open world.
 * recover_payment never signs or pays, but it does complete delivery of an earlier payment with the
 * Provider (a state change), so it is not read-only; repeating it returns the same result.
 */
export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
export const PAY_HINTS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;
export const RECOVER_HINTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** A payment refusal keeps the agent's shared outcome envelope (reason, stage, state, requestId, txHash). */
function payFail(e: unknown, log?: (m: string) => void) {
  if (!(e instanceof PaymentRefused)) return fail(e, log);
  log?.(`payment refused: ${e.reason}`);
  return {
    ...json({ ...e.outcome, blocked: e.outcome.status === "blocked", reason: e.outcome.reasonCode }),
    isError: true,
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
      // read tools: no side effect anywhere (chain reads and the backend's own index only)
      { title, description, inputSchema: input, annotations: { title, ...READ_ONLY } },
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
  const stepUp = async (): Promise<HostedPaymentPort> => {
    throw new RemoteError(403, "insufficient_scope");
  };
  const pay = c.pay ?? (c.payStepUp ? stepUp : undefined);
  if (pay) {
    const payTool = (
      name: string,
      title: string,
      description: string,
      input: z.ZodObject,
      hints: typeof PAY_HINTS | typeof RECOVER_HINTS,
      run: (agent: HostedPaymentPort, a: Record<string, unknown>) => Promise<unknown>,
    ) =>
      server.registerTool(
        name,
        { title, description, inputSchema: input, annotations: { title, ...hints } },
        async (a: Record<string, unknown>) => {
          try {
            return json(await run(await pay(), a));
          } catch (e) {
            return payFail(e, c.log);
          }
        },
      );
    payTool(
      "pay_and_call",
      "Pay and call a paid resource",
      "Requests a Provider resource, validates the HTTP 402 quote, checks this Claude session's allowlist and budget, simulates and submits PolicyVault.pay with this connection's hosted session key, then claims the resource and returns it with a verified audit. The PolicyVault enforces the Owner's caps, expiry and revocation; anything over a limit is refused before signing. If the result is pending (status \"pending\", doNotSubmitAnotherPayment: true), the payment may already be on chain: call recover_payment later with the SAME requestId and txHash, and never call pay_and_call again for it; a new pay_and_call for that session is refused until the pending payment is recovered.",
      z
        .object({
          resource: z.string().regex(/^\/(?!\/)[A-Za-z0-9/_-]{1,200}$/),
          maxAmountRaw: z
            .string()
            .regex(/^[0-9]{1,30}$/)
            .optional(),
        })
        .strict(),
      PAY_HINTS,
      (agent, a) =>
        agent.payAndCall(
          String(a.resource),
          typeof a.maxAmountRaw === "string" ? BigInt(a.maxAmountRaw) : undefined,
        ),
    );
    payTool(
      "recover_payment",
      "Recover an earlier payment (recovery-only)",
      "Completes or re-fetches an earlier payment of this session, identified by the requestId and txHash from a pending (or delivered) pay_and_call result: confirms it on chain, verifies it and claims the resource. Never quotes, signs or broadcasts, so it can never pay twice. If it is still pending, call it again later with the same ids.",
      z
        .object({
          requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
          txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
        })
        .strict(),
      RECOVER_HINTS,
      (agent, a) => agent.recoverPayment(String(a.requestId), String(a.txHash)),
    );
  }
  return server;
}
