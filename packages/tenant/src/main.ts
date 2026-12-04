#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { tenantPolicyVaultExpectation } from "@proofmeter/mcp-server";
import { AEVUM_TESTNET, chainFor, type NetworkConfig, parseTrustedProxies } from "@proofmeter/shared";
import { applyServiceUmask, assertPrivateDbFiles } from "@proofmeter/shared/node";
import { createPublicClient, http, type PublicClient } from "viem";
import { buildTenantApi } from "./api.js";
import { remoteJwks } from "./auth.js";
import { parseCorsOrigins } from "./cors.js";
import { DeploymentGuard } from "./deployments.js";
import { VaultIndexers } from "./indexers.js";
import { TenantRegistry } from "./registry.js";
import { parseViewers } from "./viewers.js";

/**
 * Multi-tenant API (Model A Phase 1). Environment:
 *   AUTH0_ISSUER         e.g. https://<tenant>.auth0.com/  (required; RS256 JWKS fetched from it)
 *   AUTH0_AUDIENCE       API identifier (required)
 *   SIWE_DOMAIN/SIWE_URI the Dashboard origin the Owner signs for (required)
 *   TENANT_DATA_DIR      registry + per-vault indexes (default .proofmeter/tenant)
 *   PROOFMETER_RPC_URL   Aevum RPC (default the configured Aevum testnet RPC)
 *   SYNC_INTERVAL_SEC    indexer sync period (default 30)
 *   PROOFMETER_TRUSTED_PROXIES optional comma-separated reverse-proxy addresses whose X-Forwarded-For is
 *                        honoured for rate limiting (unset: socket peer only; wildcards refused)
 *   TENANT_VIEWERS       optional read-only viewers: `<iss|sub>=<0xVault>` entries separated by `;`
 *   TENANT_CORS_ORIGINS  optional comma-separated exact https:// browser origins allowed cross-origin (e.g. the
 *                        hosted Dashboard). Unset: CORS off, same-origin only (local Vite proxy setup).
 *   PORT                 default 8404; binds 127.0.0.1 only (put a TLS reverse proxy in front for hosting)
 * Only chain 44005 is supported: vault runtime verification uses the pinned Aevum build (H2).
 */
function need(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
}

async function main() {
  applyServiceUmask(); // F1: before any directory or database is created
  const cfg: NetworkConfig = {
    ...AEVUM_TESTNET,
    rpcUrl: process.env.PROOFMETER_RPC_URL ?? AEVUM_TESTNET.rpcUrl,
  };
  const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) }) as PublicClient;
  const dir = process.env.TENANT_DATA_DIR ?? ".proofmeter/tenant";
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  assertPrivateDbFiles(`${dir}/tenants.sqlite`); // F1: refuse an existing over-permissive registry
  const registry = new TenantRegistry(`${dir}/tenants.sqlite`);
  const indexers = new VaultIndexers({ dir: `${dir}/index`, cfg, client, indexer: { confirmations: 6n } });
  // T5: every registered deployment is re-verified (finality + canonical block) before its index syncs
  const deployments = new DeploymentGuard({
    registry,
    indexers,
    client,
    chainId: cfg.chainId,
    expectationFor: tenantPolicyVaultExpectation,
  });
  const issuer = need("AUTH0_ISSUER");
  const app = buildTenantApi({
    registry,
    auth: { issuer, audience: need("AUTH0_AUDIENCE"), jwks: remoteJwks(issuer) },
    siwe: { domain: need("SIWE_DOMAIN"), uri: need("SIWE_URI"), chainId: cfg.chainId },
    cfg,
    client,
    indexers,
    expectationFor: tenantPolicyVaultExpectation,
    trustProxy: parseTrustedProxies(process.env.PROOFMETER_TRUSTED_PROXIES),
    deployments,
    viewers: parseViewers(process.env.TENANT_VIEWERS),
    corsOrigins: parseCorsOrigins(process.env.TENANT_CORS_ORIGINS),
  });
  const every = Number(process.env.SYNC_INTERVAL_SEC ?? 30) * 1000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      registry.purgeChallenges(); // bounded: consumed and expired challenges only
      const d = await deployments.reconcile();
      for (const [v, s] of Object.entries(d)) if (s !== "verified") app.log.warn({ vault: v }, s);
      const r = await indexers.syncAll(deployments.syncable());
      for (const [v, s] of Object.entries(r)) if (s.startsWith("error")) app.log.warn({ vault: v }, s);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, every);
  const stop = async () => {
    clearInterval(timer);
    await app.close();
    indexers.closeAll();
    registry.close?.();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await app.listen({ port: Number(process.env.PORT ?? 8404), host: "127.0.0.1" });
  void tick(); // startup pass: re-verify every registered deployment (T5) before any index syncs
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
