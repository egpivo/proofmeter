import { buildOpsApi } from "@proofmeter/ops-indexer";
import {
  DEMO_SERVICE_ID,
  FixedWindowLimiter,
  type IntentView,
  type NetworkConfig,
  policyVaultAbi,
} from "@proofmeter/shared";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { type Address, getAddress, isAddress, type PublicClient } from "viem";
import { type AuthConfig, AuthError, verifyAccessToken } from "./auth.js";
import { registerCors } from "./cors.js";
import type { HostedKeyStore } from "./hosted-keys.js";
import type { VaultIndexers } from "./indexers.js";
import { POLICY_VAULT_CREATION_CODE } from "./policy-vault-creation.generated.js";
import { RegistryError, type TenantRegistry, type VaultRecord } from "./registry.js";
import type { SiweConfig } from "./siwe.js";
import {
  ChainUnavailableError,
  type ExpectationFor,
  type FinalityPolicy,
  isSessionRevokedOnChain,
  verifySessionOnChain,
  verifyVaultDeployment,
} from "./vault-verify.js";
import { type Viewers, viewerMayRequest } from "./viewers.js";

export interface TenantApiOptions {
  registry: TenantRegistry;
  auth: AuthConfig;
  siwe: SiweConfig;
  cfg: NetworkConfig;
  client: PublicClient;
  indexers: VaultIndexers;
  expectationFor: ExpectationFor;
  /** Service the Codex session must be allowed to pay (defaults to the demo market-data service). */
  serviceId?: `0x${string}`;
  /** T5: deployment finality before registration (default DEFAULT_FINALITY: finalized/safe + 12 confirmations). */
  finality?: FinalityPolicy;
  /** T5: told about each freshly verified registration, so it is not re-verified before its first sync. */
  deployments?: { markVerified(vault: Address): void };
  logger?: boolean;
  /**
   * Owner-challenge abuse controls (defaults in CHALLENGE_LIMIT_DEFAULTS). Keys are the VERIFIED principal and
   * the server-observed client address; both are checked before any database work. Single-process state:
   * see @proofmeter/shared rate-limit.ts for the multi-instance caveat.
   */
  challengeLimits?: Partial<ChallengeLimits>;
  /** Reverse proxies whose X-Forwarded-For is honoured. Default false: socket peer only. */
  trustProxy?: string[] | false;
  /** Clock for the limiter windows (tests). */
  now?: () => number;
  /** Read-only viewers (TENANT_VIEWERS): principal -> the one registered vault it may observe. */
  viewers?: Viewers;
  /** Exact browser origins allowed cross-origin (TENANT_CORS_ORIGINS, see cors.ts). Empty: CORS off. */
  corsOrigins?: readonly string[];
  /**
   * P1 payment approvals (the same store the Provider writes intents to). The Owner lists, approves and
   * rejects intents of their own vault; nobody else can. Absent: the /api/approvals routes answer 404.
   */
  approvals?: OwnerApprovalPort;
  /**
   * Option B hosted Claude session signer: the hosted key store (KEK from a deployment secret). Absent
   * (the default): /api/hosted-session/* answer 404 hosted_signer_disabled and no key is ever generated.
   */
  hostedKeys?: Pick<HostedKeyStore, "generate">;
}

/** The ApprovalStore operations the Tenant API uses (see @proofmeter/shared/node ApprovalStore). */
export interface OwnerApprovalPort {
  forVault(vault: Address, limit?: number): IntentView[];
  byId(intentId: string): IntentView | undefined;
  decide(
    intentId: string,
    o: { vault: Address; decidedBy: string; expectedHash: string; approve: boolean },
  ): IntentView;
}

const APPROVAL_STATUS: Record<string, number> = {
  intent_not_found: 404,
  intent_hash_mismatch: 409,
  intent_expired: 409,
  intent_already_decided: 409,
  intent_integrity: 409,
};

export interface ChallengeLimits {
  perPrincipal: number;
  perIp: number;
  windowMs: number;
  /** Unconsumed, unexpired challenges allowed per principal at once. */
  maxOutstanding: number;
  maxTrackedKeys: number;
}

export const CHALLENGE_LIMIT_DEFAULTS: ChallengeLimits = {
  perPrincipal: 5,
  perIp: 20,
  windowMs: 10 * 60_000,
  maxOutstanding: 3,
  maxTrackedKeys: 10_000,
};

/** GET routes of the per-vault ops API that a tenant may read. Nothing else is forwarded. */
const OPS_ROUTES = new Set([
  "/ops/overview",
  "/ops/sessions",
  "/ops/receipts",
  "/ops/summaries",
  "/ops/visuals",
  "/ops/timeline",
]);

declare module "fastify" {
  interface FastifyRequest {
    principal?: string;
  }
}

const STATUS: Record<string, number> = {
  tenant_not_found: 404,
  vault_not_registered: 404,
  session_not_found: 404,
  tenant_disabled: 403,
  owner_already_set: 409,
  owner_in_use: 409,
  too_many_challenges: 429,
  vault_already_registered: 409,
  session_already_registered: 409,
  registry_unavailable: 503,
  chain_unavailable: 503,
  deploy_tx_already_registered: 409,
  active_session_exists: 409,
  tenant_conflict: 409,
  challenge_conflict: 409,
  conflict: 409,
  vault_suspended: 409,
  intent_not_found: 404,
  hosted_signer_disabled: 404,
  hosted_key_not_prepared: 409,
  hosted_key_pending: 409,
  hosted_key_on_chain: 409,
  hosted_key_conflict: 409,
  deployment_unverified: 503,
  vault_mismatch: 409,
  invalid_session: 400,
  chain_mismatch: 409,
};

/**
 * Tenant API for the authenticated Owner Dashboard and onboarding. Every route except /api/health needs a
 * verified Auth0 access token. The tenant is ALWAYS resolved from the verified principal (iss|sub); no
 * route accepts a tenant id, and no route lets the client choose a vault: /ops/* is answered by the ops
 * API of the caller's own registered vault, backed by that vault's own indexer database.
 */
export function buildTenantApi(o: TenantApiOptions): FastifyInstance {
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 16 * 1024, trustProxy: o.trustProxy ?? false });
  const CL: ChallengeLimits = { ...CHALLENGE_LIMIT_DEFAULTS, ...o.challengeLimits };
  const lim = (limit: number) =>
    new FixedWindowLimiter({
      limit,
      windowMs: CL.windowMs,
      maxKeys: CL.maxTrackedKeys,
      now: o.now ?? Date.now,
    });
  const challengeByIp = lim(CL.perIp);
  const viewers: Viewers = o.viewers ?? new Map();
  const challengeByPrincipal = lim(CL.perPrincipal);
  const serviceId = o.serviceId ?? DEMO_SERVICE_ID;
  const opsByVault = new Map<Address, { api: FastifyInstance; indexer: unknown }>();
  /** T3: drop a vault's cached ops API (rebuilt with current session labels on the next read). */
  const invalidateOps = async (vault: Address) => {
    const cached = opsByVault.get(vault);
    if (!cached) return;
    opsByVault.delete(vault);
    await cached.api.close().catch(() => undefined);
  };

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof AuthError) return reply.code(e.status).send({ error: e.code });
    if (e instanceof RegistryError) return reply.code(STATUS[e.code] ?? 400).send({ error: e.code });
    const ac =
      (e as { name?: string; code?: string }).name === "ApprovalError" ? (e as { code: string }).code : "";
    if (ac in APPROVAL_STATUS) return reply.code(APPROVAL_STATUS[ac] as number).send({ error: ac });
    if ((e as { validation?: unknown }).validation) return reply.code(400).send({ error: "invalid_request" });
    if ((e as { statusCode?: number }).statusCode === 413)
      return reply.code(413).send({ error: "payload_too_large" });
    app.log.error(e);
    return reply.code(500).send({ error: "internal_error" });
  });

  // CORS first: a preflight is answered (or an unknown Origin refused) before authentication
  registerCors(app, o.corsOrigins ?? []);

  app.get("/api/health", async () => ({ ok: true }));

  // authentication for everything else
  app.addHook("onRequest", async (req: FastifyRequest) => {
    const path = req.url.split("?")[0] ?? "";
    if (path === "/api/health") return;
    const p = await verifyAccessToken(req.headers.authorization, o.auth);
    req.principal = p.principal;
    // a read-only viewer may only read; refused before any handler or database work
    if (viewers.has(p.principal) && !viewerMayRequest(req.method, path))
      throw new AuthError(403, "viewer_read_only");
  });
  const principal = (req: FastifyRequest) => {
    if (!req.principal) throw new AuthError(401, "unauthorized");
    return req.principal;
  };
  const body = (req: FastifyRequest) =>
    req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
  const str = (v: unknown, name: string) => {
    if (typeof v !== "string" || v.length === 0 || v.length > 200)
      throw new RegistryError("invalid_request", name);
    return v;
  };

  // ---------------------------------------------------------------- account
  app.get("/api/me", async (req) => {
    const viewing = viewers.get(principal(req));
    if (viewing) {
      // never creates a tenant: a viewer has no account, Owner proof, sessions or onboarding
      const v = o.registry.registeredVault(viewing);
      return {
        role: "viewer",
        tenant: null,
        vault: v ? { address: v.vaultAddress, ownerAddress: v.ownerAddress } : null,
        sessions: [],
        onboardingStep: "viewer",
        chainId: o.cfg.chainId,
      };
    }
    const t = o.registry.ensureTenant(principal(req));
    const vault = o.registry.vaultForTenant(t.tenantId);
    const sessions = vault ? o.registry.sessionsForVault(vault.vaultAddress) : [];
    const step = !t.ownerAddress
      ? "prove_owner"
      : !vault
        ? "deploy_vault"
        : !sessions.some((s) => s.revokedAt === null)
          ? "create_session"
          : "ready";
    return {
      tenant: { tenantId: t.tenantId, ownerAddress: t.ownerAddress, createdAt: t.createdAt },
      vault: vault
        ? {
            address: vault.vaultAddress,
            deployTx: vault.deployTx,
            deployBlock: vault.deployBlock.toString(),
            suspended: vault.suspendedReason,
          }
        : null,
      sessions: sessions.map((s) => ({
        address: s.sessionAddress,
        runtime: s.runtime,
        createdAt: s.createdAt,
        revokedAt: s.revokedAt,
      })),
      role: "owner",
      onboardingStep: step,
      chainId: o.cfg.chainId,
    };
  });

  // ---------------------------------------------------------------- onboarding: Owner proof
  // Runs after authentication (global onRequest) and before the handler touches the database.
  const challengeGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    const byIp = challengeByIp.hit(req.ip);
    const byPrincipal = challengeByPrincipal.hit(principal(req));
    const d = !byIp.ok ? byIp : !byPrincipal.ok ? byPrincipal : undefined;
    if (d)
      return reply.code(429).header("retry-after", String(d.retryAfterSec)).send({ error: "rate_limited" });
  };
  app.post("/api/onboarding/owner-challenge", { preHandler: challengeGuard }, async (req) => {
    const p = principal(req);
    o.registry.ensureTenant(p);
    const owner = str(body(req).ownerAddress, "ownerAddress");
    if (!isAddress(owner)) throw new RegistryError("invalid_address");
    return o.registry.createOwnerChallenge(p, owner, o.siwe, { maxOutstanding: CL.maxOutstanding });
  });
  app.post("/api/onboarding/owner-proof", async (req) => {
    const b = body(req);
    const t = await o.registry.proveOwner(
      principal(req),
      str(b.nonce, "nonce"),
      str(b.signature, "signature"),
      o.siwe,
    );
    return { ownerAddress: t.ownerAddress };
  });

  // ---------------------------------------------------------------- onboarding: vault deployment
  app.get("/api/onboarding/deploy", async (req) => {
    const t = o.registry.activeTenant(principal(req));
    if (!t.ownerAddress) throw new RegistryError("owner_not_proven");
    return {
      chainId: o.cfg.chainId,
      from: t.ownerAddress,
      creationCode: POLICY_VAULT_CREATION_CODE,
      constructorArgs: { token: o.cfg.token, registry: o.cfg.registry },
      note: "Deploy from your proven Owner wallet. The server never signs or sends anything.",
    };
  });
  app.post("/api/onboarding/vault", async (req) => {
    const p = principal(req);
    const t = o.registry.activeTenant(p);
    if (!t.ownerAddress) throw new RegistryError("owner_not_proven");
    const deployTx = str(body(req).deployTx, "deployTx");
    const owner = t.ownerAddress;
    // a verification decision is only ever a RegistryError; any other failure (RPC transport) is retryable
    const v = await verifyVaultDeployment(o.client, {
      chainId: o.cfg.chainId,
      owner,
      deployTx,
      expectationFor: o.expectationFor,
      finality: o.finality,
    }).catch((e: unknown) => {
      if (e instanceof RegistryError) throw e;
      throw new ChainUnavailableError("chain read failed");
    });
    const rec = o.registry.registerVault(p, v);
    o.deployments?.markVerified(rec.vaultAddress);
    o.indexers.get(rec.vaultAddress, rec.deployBlock); // create its own index database
    return { vault: rec.vaultAddress, deployBlock: rec.deployBlock.toString() };
  });

  // ---------------------------------------------------------------- onboarding: Codex session
  app.post("/api/onboarding/session", async (req) => {
    const p = principal(req);
    const v = o.registry.vaultForPrincipal(p);
    const s = str(body(req).sessionAddress, "sessionAddress");
    if (!isAddress(s)) throw new RegistryError("invalid_address");
    await verifySessionOnChain(o.client, { vault: v.vaultAddress, session: getAddress(s), serviceId });
    const rec = o.registry.registerSession(p, getAddress(s));
    await invalidateOps(rec.vaultAddress); // T3: the new session must be labelled on the next /ops read
    return { session: rec.sessionAddress, vault: rec.vaultAddress };
  });
  app.post("/api/sessions/revoke", async (req) => {
    const p = principal(req);
    const v = o.registry.vaultForPrincipal(p);
    const s = str(body(req).sessionAddress, "sessionAddress");
    if (!isAddress(s)) throw new RegistryError("invalid_address");
    const own = o.registry.session(s);
    if (!own || own.vaultAddress !== v.vaultAddress) throw new RegistryError("session_not_found");
    // the Owner revokes on chain from their own wallet; the registry only records what the chain shows
    if (!(await isSessionRevokedOnChain(o.client, v.vaultAddress, own.sessionAddress)))
      throw new RegistryError("not_revoked_on_chain", "send revokeSession from your Owner wallet first");
    const rec = o.registry.revokeSession(p, own.sessionAddress);
    await invalidateOps(rec.vaultAddress); // T3
    // separate outcomes: the on-chain revocation (verified above), the registry record, the hosted key
    return {
      session: rec.sessionAddress,
      revokedOnChain: true,
      revokedAt: rec.revokedAt,
      runtime: rec.runtime,
      hostedKey: rec.hostedKey,
    };
  });

  // ---------------------------------------------------------------- Option B: hosted Claude session
  // Off unless the deployment configures a hosted key store (HOSTED_SIGNER_KEK). The Owner never sends
  // or receives a key: prepare generates the session key server side and returns only its address; the
  // Owner then calls PolicyVault.createSession for that address from their own wallet, with their own
  // caps, expiry and allowlist; register verifies that on chain and activates the Claude session.
  app.post("/api/hosted-session/prepare", async (req) => {
    if (!o.hostedKeys) throw new RegistryError("hosted_signer_disabled");
    const p = principal(req);
    const v = o.registry.vaultForPrincipal(p);
    if (v.suspendedAt !== null) throw new RegistryError("deployment_unverified");
    // never replace a pending key implicitly: GET /api/hosted-session/pending resumes it
    if (o.registry.pendingHostedKey(v.vaultAddress)) throw new RegistryError("hosted_key_pending");
    const sealed = await o.hostedKeys.generate(v.vaultAddress, o.cfg.chainId);
    o.registry.putPendingHostedKey(p, sealed);
    return {
      runtime: "claude",
      sessionAddress: sealed.sessionAddress,
      vault: v.vaultAddress,
      chainId: o.cfg.chainId,
      next: "From your Owner wallet call PolicyVault.createSession for this address with the caps, expiry and services you allow Claude, then call /api/hosted-session/register.",
    };
  });
  app.post("/api/hosted-session/register", async (req) => {
    if (!o.hostedKeys) throw new RegistryError("hosted_signer_disabled");
    const p = principal(req);
    const v = o.registry.vaultForPrincipal(p);
    const s = str(body(req).sessionAddress, "sessionAddress");
    if (!isAddress(s)) throw new RegistryError("invalid_address");
    const pending = o.registry.pendingHostedKey(v.vaultAddress);
    if (pending?.sessionAddress !== getAddress(s)) throw new RegistryError("hosted_key_not_prepared");
    // exact chain: the key was sealed for this deployment's chain, and the RPC really is that chain
    if (pending.chainId !== o.cfg.chainId) throw new RegistryError("chain_mismatch");
    const rpcChain = await o.client.getChainId().catch(() => {
      throw new ChainUnavailableError("chain read failed");
    });
    if (rpcChain !== o.cfg.chainId) throw new RegistryError("chain_mismatch");
    await verifySessionOnChain(o.client, { vault: v.vaultAddress, session: getAddress(s), serviceId });
    const rec = o.registry.registerSession(p, getAddress(s), "claude");
    await invalidateOps(rec.vaultAddress);
    return {
      session: rec.sessionAddress,
      vault: rec.vaultAddress,
      runtime: rec.runtime,
      custody: rec.custody,
    };
  });

  /** Public on-chain facts about a pending hosted key's address (read-only; fails closed if unreadable). */
  const pendingChainState = async (vault: Address, session: Address) => {
    try {
      const [s, balance, block] = await Promise.all([
        o.client.readContract({
          address: vault,
          abi: policyVaultAbi,
          functionName: "getSession",
          args: [session],
        }),
        o.client.getBalance({ address: session }),
        o.client.getBlock(),
      ]);
      const createdOnChain = s.generation > 0n;
      return {
        createdOnChain,
        revoked: s.revoked,
        expiry: Number(s.expiry),
        authorized: createdOnChain && !s.revoked && block.timestamp < BigInt(s.expiry),
        nativeBalanceWei: balance.toString(),
      };
    } catch {
      throw new ChainUnavailableError("chain read failed");
    }
  };

  /** The caller's pending (prepared, not registered) hosted key, so onboarding can resume in any browser. */
  app.get("/api/hosted-session/pending", async (req) => {
    if (!o.hostedKeys) throw new RegistryError("hosted_signer_disabled");
    const v = o.registry.vaultForPrincipal(principal(req));
    const p = o.registry.pendingHostedKey(v.vaultAddress);
    if (!p) return { pending: null };
    return {
      pending: {
        sessionAddress: p.sessionAddress,
        chainId: p.chainId,
        onChain: await pendingChainState(v.vaultAddress, p.sessionAddress),
      },
    };
  });

  /**
   * Deletes the caller's prepared but never activated hosted key (an active session is revoked instead).
   * Once the address was created on chain or holds gas, deleting its key needs the Owner's explicit
   * acknowledgement ({ acknowledgeOnChain: true }): an authorized session should also be revoked, and gas
   * sent to it becomes unrecoverable.
   */
  app.post("/api/hosted-session/discard", async (req) => {
    if (!o.hostedKeys) throw new RegistryError("hosted_signer_disabled");
    const v = o.registry.vaultForPrincipal(principal(req));
    const p = o.registry.pendingHostedKey(v.vaultAddress);
    if (!p) throw new RegistryError("hosted_key_not_prepared");
    const onChain = await pendingChainState(v.vaultAddress, p.sessionAddress);
    if ((onChain.createdOnChain || onChain.nativeBalanceWei !== "0") && body(req).acknowledgeOnChain !== true)
      throw new RegistryError(
        "hosted_key_on_chain",
        "this address was created on chain or holds gas; discard only with acknowledgeOnChain",
      );
    const discarded = o.registry.discardPendingHostedKey(principal(req));
    if (discarded !== p.sessionAddress) throw new RegistryError("hosted_key_not_prepared");
    return { sessionAddress: discarded, hostedKey: "deleted", onChain };
  });

  /** Codex plugin descriptor for the caller's own active session (no secrets: addresses only). */
  app.get("/api/codex-descriptor", async (req) => {
    const p = principal(req);
    const t = o.registry.activeTenant(p);
    const v = o.registry.vaultForPrincipal(p);
    const s = o.registry.activeSessionForRuntime(v.vaultAddress, "codex");
    if (!s) throw new RegistryError("session_not_found");
    return {
      schema: "proofmeter.codex-session/v2",
      sessionAddress: s.sessionAddress,
      vaultAddress: v.vaultAddress,
      ownerAddress: t.ownerAddress,
      chainId: o.cfg.chainId,
      note: "Save as session.json in the ProofMeter Codex plugin data directory, next to your local session keystore. Contains no keys.",
    };
  });

  // ---------------------------------------------------------------- P1: payment approvals (Owner only)
  /**
   * The caller must be an active tenant with a PROVEN Owner wallet and a registered vault. Viewers never get
   * here (viewerMayRequest refuses every /api/approvals route with 403 before any handler runs).
   */
  const ownerVault = (req: FastifyRequest): Address => {
    const p = principal(req);
    let t: ReturnType<TenantRegistry["activeTenant"]>;
    try {
      t = o.registry.activeTenant(p);
    } catch (e) {
      // no tenant, or a disabled one: not an Owner of anything
      if (e instanceof RegistryError && (e.code === "tenant_not_found" || e.code === "tenant_disabled"))
        throw new AuthError(403, "not_vault_owner");
      throw e;
    }
    if (!t.ownerAddress) throw new AuthError(403, "owner_not_proven");
    const v = o.registry.vaultForTenant(t.tenantId);
    if (!v) throw new AuthError(403, "not_vault_owner");
    return v.vaultAddress;
  };
  if (o.approvals) {
    const ap = o.approvals;
    app.get("/api/approvals", async (req) => {
      const vault = ownerVault(req);
      return { vault, intents: ap.forVault(vault, 50) };
    });
    const decide = (approve: boolean) => async (req: FastifyRequest) => {
      const vault = ownerVault(req);
      const id = str((req.params as { intentId?: unknown }).intentId, "intentId");
      const expected = str(body(req).intentHash, "intentHash");
      if (!/^0x[0-9a-fA-F]{64}$/.test(expected)) throw new RegistryError("invalid_request", "intentHash");
      const cur = ap.byId(id);
      if (!cur) throw new RegistryError("intent_not_found");
      // another tenant's intent: refused, never decided (and never revealed beyond "not yours")
      if (getAddress(cur.vault) !== vault) throw new AuthError(403, "not_vault_owner");
      const v = ap.decide(id, { vault, decidedBy: principal(req), expectedHash: expected, approve });
      return { intent: v };
    };
    app.post("/api/approvals/:intentId/approve", decide(true));
    app.post("/api/approvals/:intentId/reject", decide(false));
  }

  // ---------------------------------------------------------------- tenant-scoped ops (read-only)
  app.get("/ops/*", async (req: FastifyRequest, reply: FastifyReply) => {
    // the client never chooses the vault: a tenant sees its own, a viewer only its configured one
    const viewing = viewers.get(principal(req));
    let v: VaultRecord;
    if (viewing) {
      const rec = o.registry.registeredVault(viewing);
      if (!rec) return reply.code(503).send({ error: "viewer_vault_unavailable" });
      v = rec;
    } else v = o.registry.vaultForPrincipal(principal(req));
    const [path, query] = req.url.split("?");
    if (!OPS_ROUTES.has(path ?? "")) return reply.code(404).send({ error: "not_found" });
    // T5: a vault whose deployment failed re-verification is not served (fail closed)
    if (v.suspendedAt !== null) return reply.code(503).send({ error: "deployment_unverified" });
    const indexer = o.indexers.get(v.vaultAddress, v.deployBlock);
    // T3/T5: rebuild when invalidated, or when the vault's index was reset after a deployment change
    if (opsByVault.get(v.vaultAddress)?.indexer !== indexer) await invalidateOps(v.vaultAddress);
    let ops = opsByVault.get(v.vaultAddress)?.api;
    if (!ops) {
      const labels: Record<string, string> = {};
      for (const s of o.registry.sessionsForVault(v.vaultAddress))
        labels[s.sessionAddress] = s.runtime === "claude" ? "Claude" : "Codex";
      ops = buildOpsApi({
        cfg: o.indexers.cfgFor(v.vaultAddress, v.deployBlock),
        publicClient: o.client,
        indexer,
        // Codex telemetry lives on the reviewer's own machine; the server has none (never fabricated)
        attempts: () => [],
        labels,
      });
      opsByVault.set(v.vaultAddress, { api: ops, indexer });
    }
    const r = await ops.inject({ method: "GET", url: `${path}${query ? `?${query}` : ""}` });
    reply.header("x-proofmeter-telemetry", "unavailable-server-side");
    return reply.code(r.statusCode).type("application/json").send(r.body);
  });

  app.addHook("onClose", async () => {
    for (const a of opsByVault.values()) await a.api.close();
  });
  return app;
}
