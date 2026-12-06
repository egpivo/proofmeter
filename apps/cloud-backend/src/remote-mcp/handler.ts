/**
 * Read-only remote MCP over Streamable HTTP inside the backend Durable Object (web-standard Request/Response).
 * Protocol handling follows the reviewed Phase 1 handler (RFC 9728 metadata path, Host/Origin checks, body
 * cap, stateless JSON responses); the Node/Caddy/Unix-socket parts are not used on Workers.
 *
 * Authorization chain per request: bearer (issuer, audience = the MCP resource URL, allowlisted client,
 * scope proofmeter.read, lifetime) -> Auth0 principal `iss|sub` -> the principal's ACTIVE tenant and its
 * registered vault (the same registry the Dashboard uses) -> exactly one active registered session -> that
 * session live on chain. The vault and session never come from the request.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { FixedWindowLimiter, type NetworkConfig } from "@proofmeter/shared";
import type { TenantRegistry, VaultIndexers } from "@proofmeter/tenant";
import type { JWTVerifyGetKey } from "jose";
import type { PublicClient } from "viem";
import { BearerShapeError, challenge, extractBearer, REQUIRED_SCOPE, verifyAccessToken } from "./auth.js";
import { RemoteError } from "./errors.js";
import { type HostedPayments, PAY_SCOPE } from "./payments.js";
import { assertSessionActive, createRemoteMcpServer, REMOTE_PAY_TOOLS } from "./tools.js";

export const MAX_BODY_BYTES = 64 * 1024;
/** Existing backend limiter (@proofmeter/shared FixedWindowLimiter), reused with the reviewed policy. */
export const REMOTE_LIMITS = {
  /** Valid calls per authenticated principal per window (a shared Claude egress IP is never throttled). */
  perPrincipal: 60,
  /** Failed authentications per client IP per window (charged only after a failure, reviewed DV-3). */
  authFailuresPerIp: 20,
  windowMs: 60_000,
  /** Requests in flight at once (they interleave only while awaiting RPC/JWKS). */
  maxInFlight: 16,
} as const;
export const METADATA_WELL_KNOWN = "/.well-known/oauth-protected-resource";

/** RFC 9728 §3.1 (reviewed): /mcp -> /.well-known/oauth-protected-resource/mcp. */
export function protectedResourceMetadataPath(publicUrl: string): string {
  const u = new URL(publicUrl);
  if (u.search !== "" || u.hash !== "") throw new Error("resource URL must not contain a query or fragment");
  return u.pathname === "/" ? METADATA_WELL_KNOWN : `${METADATA_WELL_KNOWN}${u.pathname}`;
}

export interface RemoteMcpConfig {
  /** Public MCP resource URL (also the Auth0 API identifier, i.e. the token audience). */
  publicUrl: string;
  /** Auth0 issuer, e.g. https://<tenant>.us.auth0.com/ (same as the Dashboard). */
  issuer: string;
  clientIds: ReadonlySet<string>;
  jwks: JWTVerifyGetKey;
  registry: TenantRegistry;
  indexers: VaultIndexers;
  client: PublicClient;
  /** Origins allowed when an Origin header is present. */
  allowedOrigins: readonly string[];
  now?: () => number;
  log?: (msg: string) => void;
  limits?: Partial<Record<keyof typeof REMOTE_LIMITS, number>>;
  /**
   * Option B hosted Claude payments. Absent (the default): no pay tool exists and proofmeter.pay is not
   * advertised; the connector stays read-only.
   */
  payments?: HostedPayments;
}

/** Parses the deployment variables; undefined (remote MCP off, /mcp is 404) unless both are set. */
export function remoteMcpEnv(e: { MCP_PUBLIC_URL?: string; MCP_OAUTH_CLIENT_IDS?: string }) {
  const url = e.MCP_PUBLIC_URL;
  const ids = e.MCP_OAUTH_CLIENT_IDS;
  if (url === undefined && ids === undefined) return undefined;
  if (!url || !ids) throw new Error("MCP_PUBLIC_URL and MCP_OAUTH_CLIENT_IDS must be set together");
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("MCP_PUBLIC_URL must be https");
  protectedResourceMetadataPath(url);
  const clientIds = new Set(
    ids
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (clientIds.size === 0) throw new Error("MCP_OAUTH_CLIENT_IDS is empty");
  return { publicUrl: url, clientIds };
}

const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

export const PAY_CHALLENGE_SCOPE = `${REQUIRED_SCOPE} ${PAY_SCOPE}`;

/** True if the JSON-RPC body (or any message of a batch) is a tools/call of a payment tool. */
function callsPayTool(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    const x = m as { method?: unknown; params?: { name?: unknown } } | null;
    return x?.method === "tools/call" && (REMOTE_PAY_TOOLS as readonly unknown[]).includes(x.params?.name);
  });
}

export function createRemoteMcp(c: RemoteMcpConfig) {
  const pub = new URL(c.publicUrl);
  const metadataPath = protectedResourceMetadataPath(c.publicUrl);
  const metadataUrl = `${pub.origin}${metadataPath}`;
  const auth = {
    issuer: c.issuer,
    audience: c.publicUrl,
    jwks: c.jwks,
    resourceMetadataUrl: metadataUrl,
    clientIds: c.clientIds,
    ...(c.now ? { now: c.now } : {}),
    // while hosted payments are enabled, new authorizations request both scopes (MCP Scope Selection)
    challengeScope: c.payments ? PAY_CHALLENGE_SCOPE : REQUIRED_SCOPE,
  };
  const metadata = {
    resource: c.publicUrl,
    authorization_servers: [c.issuer],
    scopes_supported: c.payments ? [REQUIRED_SCOPE, PAY_SCOPE] : [REQUIRED_SCOPE],
    bearer_methods_supported: ["header"],
  };

  const L = { ...REMOTE_LIMITS, ...c.limits };
  const nowSec = c.now;
  const clock = nowSec ? () => nowSec() * 1000 : undefined;
  const principals = new FixedWindowLimiter({
    limit: L.perPrincipal,
    windowMs: L.windowMs,
    ...(clock ? { now: clock } : {}),
  });
  const authFailures = new FixedWindowLimiter({
    limit: L.authFailuresPerIp,
    windowMs: L.windowMs,
    ...(clock ? { now: clock } : {}),
  });
  let inFlight = 0;
  const busy = (retryAfterSec: number) =>
    new RemoteError(429, "rate_limited", undefined, { "Retry-After": String(retryAfterSec) });

  const matches = (path: string) => path === metadataPath || path === pub.pathname;

  async function handle(req: Request): Promise<Response> {
    // the Worker sets X-Forwarded-For to CF-Connecting-IP and drops client-supplied forwarding headers
    const ip = req.headers.get("x-forwarded-for") ?? "unknown";
    if (inFlight >= L.maxInFlight)
      return send(503, { error: "temporarily_unavailable" }, { "Retry-After": "1" });
    inFlight++;
    try {
      const url = new URL(req.url);
      if (url.host !== pub.host) throw new RemoteError(403, "forbidden_host");
      const origin = req.headers.get("origin");
      if (origin !== null && !c.allowedOrigins.includes(origin))
        throw new RemoteError(403, "forbidden_origin");
      if (url.pathname === metadataPath) {
        if (req.method !== "GET")
          throw new RemoteError(405, "method_not_allowed", undefined, { Allow: "GET" });
        return send(200, metadata);
      }
      if (req.method !== "POST")
        throw new RemoteError(405, "method_not_allowed", undefined, { Allow: "POST" });
      const ctype = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (ctype !== "application/json") throw new RemoteError(415, "unsupported_media_type");
      const len = req.headers.get("content-length");
      if (len !== null && (!/^[0-9]+$/.test(len) || Number(len) > MAX_BODY_BYTES))
        throw new RemoteError(413, "payload_too_large");
      const raw = await req.text();
      if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES)
        throw new RemoteError(413, "payload_too_large");
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new RemoteError(400, "invalid_json");
      }

      // 1. token
      let id: Awaited<ReturnType<typeof verifyAccessToken>>;
      try {
        let token: string;
        try {
          token = extractBearer(req.headers.get("authorization") ?? undefined);
        } catch (e) {
          if (!(e instanceof BearerShapeError)) throw e;
          // scope discovery: the challenge names the resource metadata AND the required scope
          throw new RemoteError(401, e.kind === "missing" ? "unauthorized" : "invalid_token", e.kind, {
            "WWW-Authenticate": challenge(
              auth,
              e.kind === "missing" ? undefined : "invalid_token",
              auth.challengeScope,
            ),
          });
        }
        id = await verifyAccessToken(token, auth);
      } catch (e) {
        // only failures are charged to the client IP; past the limit a failing client gets 429
        if (e instanceof RemoteError && (e.status === 401 || e.status === 403)) {
          const d = authFailures.hit(ip);
          if (!d.ok) throw busy(d.retryAfterSec);
        }
        throw e;
      }
      const d = principals.hit(id.principal);
      if (!d.ok) throw busy(d.retryAfterSec);

      // 2. tenant and vault (the Dashboard's registry; a viewer or unknown principal has none)
      let vault: ReturnType<TenantRegistry["vaultForPrincipal"]>;
      try {
        vault = c.registry.vaultForPrincipal(id.principal);
      } catch {
        throw new RemoteError(403, "no_tenant");
      }
      if (vault.suspendedAt !== null) throw new RemoteError(503, "deployment_unverified");

      // 3. the session this connector is bound to: the tenant's active hosted Claude session when one is
      //    registered (the only session a remote token can ever pay with); otherwise, read-only, the vault's
      //    single active session (the pre-Option-B binding; never payable).
      const claude = c.registry.activeSessionForRuntime(vault.vaultAddress, "claude");
      let session: `0x${string}`;
      if (claude) session = claude.sessionAddress;
      else {
        const active = c.registry.sessionsForVault(vault.vaultAddress).filter((s) => s.revokedAt === null);
        if (active.length === 0) throw new RemoteError(403, "no_active_session");
        if (active.length > 1) throw new RemoteError(503, "temporarily_unavailable", "ambiguous session");
        session = (active[0] as { sessionAddress: `0x${string}` }).sessionAddress;
      }

      // 4. live on chain
      const cfg: NetworkConfig = c.indexers.cfgFor(vault.vaultAddress, vault.deployBlock);
      try {
        await assertSessionActive(c.client, cfg, session);
      } catch (e) {
        if (e instanceof RemoteError) throw e;
        // the chain could not be read (RPC down, request budget): retryable, never a 500 and never a pass
        throw new RemoteError(503, "temporarily_unavailable", e instanceof Error ? e.message : String(e), {
          "Retry-After": "5",
        });
      }

      // 5. payment capability: proofmeter.pay AND a hosted Claude session AND hosted payments enabled
      const payments = c.payments;
      const payable = payments !== undefined && claude !== undefined;
      const canPay = payable && id.scopes.has(PAY_SCOPE);
      // MCP step-up (RFC 6750 §3.1): a token without proofmeter.pay that calls a payment tool on a payable
      // session gets 403 insufficient_scope naming BOTH scopes, before any tool runs. Nothing is signed.
      if (payable && !canPay && callsPayTool(body))
        throw new RemoteError(403, "insufficient_scope", "payment tool needs proofmeter.pay", {
          "WWW-Authenticate": `${challenge(auth, "insufficient_scope", PAY_CHALLENGE_SCOPE)}, error_description="Payment requires the proofmeter.pay scope"`,
        });
      const owner = canPay ? c.registry.activeTenant(id.principal).ownerAddress : null;
      if (canPay && !owner) throw new RemoteError(403, "no_tenant");
      const ref = { vault: vault.vaultAddress, owner: owner as `0x${string}`, session, cfg };
      const server = createRemoteMcpServer({
        ...(canPay ? { pay: () => payments.agentFor(ref) } : payable ? { payStepUp: true } : {}),
        client: c.client,
        cfg,
        indexer: c.indexers.get(vault.vaultAddress, vault.deployBlock),
        session,
        ...(c.log ? { log: c.log } : {}),
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(req, { parsedBody: body });
      } finally {
        void transport.close();
        void server.close();
      }
    } catch (e) {
      const err =
        e instanceof RemoteError
          ? e
          : new RemoteError(500, "internal_error", e instanceof Error ? e.message : String(e));
      if (err.internal || err.status >= 500) c.log?.(`remote mcp ${err.code}: ${err.internal ?? ""}`);
      return send(err.status, { error: err.code }, err.headers);
    } finally {
      inFlight--;
    }
  }
  return { matches, handle, metadataPath };
}
