/**
 * ProofMeter backend as ONE SQLite-backed Durable Object: the Tenant API and the Provider API of the existing
 * packages, composed exactly as their Node entry points (packages/tenant/src/main.ts,
 * packages/provider-api/src/server.ts) do, on the cloud runtime adapters. One instance = one process: the
 * single-writer SQLite, in-memory rate limiters and caches keep their existing semantics.
 *
 * Never holds a key and never signs: the Owner signs in the browser, the agent session key stays on the
 * Desktop plugin.
 */

import { DurableObject } from "cloudflare:workers";
import { tenantPolicyVaultExpectation } from "@proofmeter/mcp-server";
import { buildProviderApp, PROVIDER_LIMIT_DEFAULTS, resolveProviderMode } from "@proofmeter/provider-api";
import {
  AEVUM_TESTNET,
  BlockscoutExplorer,
  chainFor,
  DEMO_SERVICE_ID,
  type NetworkConfig,
} from "@proofmeter/shared";
import { ApprovalStore, DisagreementLedger, TelemetryStore } from "@proofmeter/shared/node";
import {
  buildTenantApi,
  DeploymentGuard,
  HostedKeyStore,
  parseCorsOrigins,
  parseKek,
  parseViewers,
  remoteJwks,
  TenantRegistry,
  VaultIndexers,
} from "@proofmeter/tenant";
import { createPublicClient, http, type PublicClient } from "viem";
import { parseRequireApproval } from "./approval-flag.js";
import { handleRequest } from "./handle.js";
import { type HostedSignerEnv, parseHostedSignerEnv } from "./hosted-signer-env.js";
import {
  ALARM_SUBREQUEST_BUDGET,
  alarmPeriodMs,
  newBoundedSyncState,
  nextAlarmDelayMs,
  runMaintenance,
  syncVaultsBounded,
} from "./maintenance.js";
import { createRemoteMcp, remoteMcpEnv } from "./remote-mcp/handler.js";
import { createHostedPayments } from "./remote-mcp/payments.js";
import { installSubrequestBudget, subrequestsRemaining, withSubrequestBudget } from "./subrequest-budget.js";

/**
 * Outbound requests that must remain before signing, so a signed payment can always be broadcast within the
 * same invocation. Measured in workerd (Aevum fork): 6 from the pre-sign check through the broadcast
 * (pending nonce, gas price, 2x chainId + getCode for the H2 boundary, sendRawTransaction). Worst case with
 * viem's default 3 retries on each of the 5 reads, the broadcast never retried: 5 x 4 + 1 = 21.
 */
export const RESERVE_FOR_SIGNING = 21;

import type { FastifyShim } from "./shims/fastify.js";
import { setFsMode } from "./shims/fs.js";
import { durableObjectBackend, setSqlBackend } from "./shims/sql-backend.js";
import { resetSqliteShim } from "./shims/sqlite.js";

export interface Env extends HostedSignerEnv {
  BACKEND: DurableObjectNamespace;
  AUTH0_ISSUER: string;
  AUTH0_AUDIENCE: string;
  SIWE_DOMAIN: string;
  SIWE_URI: string;
  TENANT_CORS_ORIGINS?: string;
  TENANT_VIEWERS?: string;
  PROOFMETER_RPC_URL?: string;
  SYNC_INTERVAL_SEC?: string;
  /**
   * P1: "1" makes the Provider deliver only payments whose Owner approval was consumed. Off by default so a
   * deploy changes nothing until the plugins enforce approval (rollout: backend, plugins, then this flag).
   */
  REQUIRE_PAYMENT_APPROVAL?: string;
  /**
   * Read-only remote MCP (Claude Web/Mobile). Off unless both are set: the public MCP resource URL (equal to
   * the Auth0 API identifier, i.e. the token audience) and the allowlisted OAuth client ID(s), comma-separated.
   */
  MCP_PUBLIC_URL?: string;
  MCP_OAUTH_CLIENT_IDS?: string;
}

/** Virtual database paths (namespaces in this object's SQLite; the same layout as the hosted Node services). */
export const PATHS = {
  registry: "/proofmeter/tenant/tenants.sqlite",
  indexDir: "/proofmeter/tenant/index",
  provider: "/proofmeter/provider/provider.sqlite",
  ops: "/proofmeter/provider/ops.sqlite",
  ledger: "/proofmeter/provider/provider-disagreements.sqlite",
  approvals: "/proofmeter/tenant/approvals.sqlite",
  /** One payment journal per hosted Claude session (Option B). */
  hostedDir: "/proofmeter/hosted",
} as const;

/** The Worker is the only caller; it forwards the Cloudflare client address as X-Forwarded-For. */
const WORKER_PEER = "127.0.0.1";

function need(env: Env, k: keyof Env): string {
  const v = env[k];
  if (typeof v !== "string" || v === "") throw new Error(`${String(k)} is required`);
  return v;
}

export class ProofMeterBackend extends DurableObject<Env> {
  private tenant!: FastifyShim;
  private provider!: FastifyShim;
  private tick!: () => Promise<boolean>;
  private sweep!: () => number;
  private everyMs = 30_000;
  private remote: ReturnType<typeof createRemoteMcp> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    installSubrequestBudget();
    setFsMode("workers");
    setSqlBackend(durableObjectBackend(ctx.storage as never));
    resetSqliteShim();
    ctx.blockConcurrencyWhile(async () => this.init());
  }

  private async init(): Promise<void> {
    const env = this.env;
    const cfg: NetworkConfig = { ...AEVUM_TESTNET, rpcUrl: env.PROOFMETER_RPC_URL ?? AEVUM_TESTNET.rpcUrl };
    const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) }) as PublicClient;
    this.everyMs = alarmPeriodMs(
      Number(env.SYNC_INTERVAL_SEC ?? 30),
      PROVIDER_LIMIT_DEFAULTS.sweepIntervalMs,
    );

    // ---- Tenant API (packages/tenant/src/main.ts)
    const registry = new TenantRegistry(PATHS.registry);
    // P1: payment intents (written by the Provider at quote time) and Owner decisions (Tenant API)
    const approvals = new ApprovalStore(PATHS.approvals);
    const indexers = new VaultIndexers({ dir: PATHS.indexDir, cfg, client, indexer: { confirmations: 6n } });
    const deployments = new DeploymentGuard({
      registry,
      indexers,
      client,
      chainId: cfg.chainId,
      expectationFor: tenantPolicyVaultExpectation,
    });
    const issuer = need(env, "AUTH0_ISSUER");
    // ---- Option B hosted Claude session signer: OFF unless HOSTED_SIGNER_KEK is set
    const mcp = remoteMcpEnv(env);
    const hosted = parseHostedSignerEnv(env);
    if (hosted && !mcp) throw new Error("HOSTED_SIGNER_KEK requires the remote MCP (MCP_PUBLIC_URL)");
    const hostedKeys = hosted ? await HostedKeyStore.create(parseKek(hosted.kek), hosted.kekId) : undefined;
    this.tenant = buildTenantApi({
      registry,
      auth: { issuer, audience: need(env, "AUTH0_AUDIENCE"), jwks: remoteJwks(issuer) },
      siwe: { domain: need(env, "SIWE_DOMAIN"), uri: need(env, "SIWE_URI"), chainId: cfg.chainId },
      cfg,
      client,
      indexers,
      expectationFor: tenantPolicyVaultExpectation,
      trustProxy: [WORKER_PEER],
      deployments,
      viewers: parseViewers(env.TENANT_VIEWERS),
      corsOrigins: parseCorsOrigins(env.TENANT_CORS_ORIGINS),
      approvals,
      ...(hostedKeys ? { hostedKeys } : {}),
    }) as unknown as FastifyShim;
    // ---- Remote MCP; read-only unless the hosted signer is configured (then proofmeter.pay, Claude session only)
    const boundaryClient = createPublicClient({
      chain: chainFor(cfg),
      transport: http(cfg.rpcUrl, { retryCount: 0 }),
    });
    const payments =
      hosted && hostedKeys && mcp
        ? createHostedPayments({
            registry,
            keys: hostedKeys,
            client,
            providerUrl: new URL(mcp.publicUrl).origin,
            // in-process dispatch to this object's own Provider (no Worker self-fetch, no extra subrequest)
            fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
              handleRequest(this.provider, new Request(input, init), WORKER_PEER)) as typeof fetch,
            policy: hosted.policy,
            dbDir: PATHS.hostedDir,
            boundaryRpc: { request: (a) => boundaryClient.request(a as never) },
            requestBudget: { remaining: subrequestsRemaining, reserveForSigning: RESERVE_FOR_SIGNING },
          })
        : undefined;
    this.remote = mcp
      ? createRemoteMcp({
          ...mcp,
          issuer,
          jwks: remoteJwks(issuer),
          registry,
          indexers,
          client,
          allowedOrigins: [],
          log: (m) => console.warn(m),
          ...(payments ? { payments } : {}),
        })
      : undefined;
    let running = false;
    const syncState = newBoundedSyncState();
    // returns true while an index pass has not reached its target (the next alarm then comes early)
    this.tick = async () => {
      if (running) return false;
      running = true;
      try {
        registry.purgeChallenges();
        const d = await deployments.reconcile();
        for (const [v, s] of Object.entries(d)) if (s !== "verified") console.warn("deployment", v, s);
        // bounded per alarm (Workers Free subrequest limit): see maintenance.ts
        const r = await syncVaultsBounded({
          vaults: deployments.syncable(),
          remaining: subrequestsRemaining,
          state: syncState,
          sync: (v, limit) => indexers.get(v.vaultAddress, v.deployBlock).sync(limit),
        });
        for (const [v, s] of Object.entries(r.results))
          if (s.startsWith("error")) console.warn("index", v, s);
        return r.behind;
      } finally {
        running = false;
      }
    };

    // ---- Provider API (packages/provider-api/src/server.ts), multi-tenant only, never prompt injection
    const mode = resolveProviderMode({
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: PATHS.registry,
    } as never);
    this.provider = buildProviderApp({
      cfg,
      publicClient: client,
      serviceId: DEMO_SERVICE_ID,
      dbPath: PATHS.provider,
      telemetry: new TelemetryStore(PATHS.ops),
      logger: false,
      disagreements: new DisagreementLedger(PATHS.ledger, { mustNotAlias: [PATHS.provider, PATHS.ops] }),
      ...(cfg.explorerUrl ? { explorer: new BlockscoutExplorer({ origin: cfg.explorerUrl }) } : {}),
      ...(mode.multiVault ? { multiVault: mode.multiVault } : {}),
      approvals,
      // P1 optional per-payment Owner approval: OFF unless exactly "1"; any other value fails closed.
      requireApproval: parseRequireApproval(env.REQUIRE_PAYMENT_APPROVAL),
      trustProxy: [WORKER_PEER],
      sweepScheduler: "host", // run by alarm() below, at least every sweepIntervalMs
    }) as unknown as FastifyShim;
    this.sweep = () =>
      (this.provider as unknown as { proofmeterSweepQuotes: () => number }).proofmeterSweepQuotes();

    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1_000);
  }

  /** Quote-retention sweep and sync pass (T5 + per-vault indexing), independently; then the next alarm. */
  async alarm(): Promise<void> {
    let behind = false;
    try {
      const r = await withSubrequestBudget(
        () =>
          runMaintenance({
            sweep: this.sweep,
            sync: async () => {
              behind = await this.tick();
            },
          }),
        ALARM_SUBREQUEST_BUDGET,
      );
      if (r.sweepError) console.warn("quote retention sweep failed", r.sweepError);
      if (r.syncError) console.warn("sync pass failed", r.syncError);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + nextAlarmDelayMs(this.everyMs, behind));
    }
  }

  async fetch(req: Request): Promise<Response> {
    // every request handled by this object stays below the Workers subrequest limit (see subrequest-budget.ts)
    return withSubrequestBudget(() => this.route(req));
  }

  private async route(req: Request): Promise<Response> {
    const p = new URL(req.url).pathname;
    if (this.remote?.matches(p)) return this.remote.handle(req);
    const app = p.startsWith("/api/") || p.startsWith("/ops/") ? this.tenant : this.provider;
    return handleRequest(app, req, WORKER_PEER);
  }
}
