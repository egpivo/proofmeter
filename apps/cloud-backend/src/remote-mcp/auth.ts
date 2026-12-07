/**
 * Remote MCP bearer verification. Reused from the reviewed Phase 1 implementation
 * (feat/remote-mcp-readonly, packages/mcp-server/src/remote/auth.ts; snapshot
 * ~/proofmeter-audit/remote-mcp-snapshot-20261206) with one addition: the token must have been issued to
 * an allowlisted OAuth client (the manually registered Claude client), checked on `azp` / `client_id`.
 */
import {
  decodeProtectedHeader,
  type JWTPayload,
  type JWTVerifyGetKey,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import { RemoteError } from "./errors.js";

export const REQUIRED_SCOPE = "proofmeter.read";
export const ALLOWED_ALGS = ["RS256", "ES256"] as const;
export const MAX_LIFETIME_SEC = 900;
export const CLOCK_SKEW_SEC = 30;
/** Cheap structural bound applied before any cryptography. */
export const MAX_TOKEN_CHARS = 4096;

export interface AuthConfig {
  issuer: string;
  /** The MCP resource URL; the token's `aud` must contain it. */
  audience: string;
  /** createRemoteJWKSet(...) in production; a local key set in tests. */
  jwks: JWTVerifyGetKey;
  /** URL of the RFC 9728 metadata, used in the WWW-Authenticate challenge. */
  resourceMetadataUrl: string;
  /** OAuth client IDs allowed to call (Auth0 puts the client in `azp`; RFC 9068 uses `client_id`). */
  clientIds: ReadonlySet<string>;
  /** Seconds since epoch (injectable for tests). */
  now?: () => number;
  /**
   * Scope named in 401/403 challenges (MCP Scope Selection Strategy: clients request the challenged scope).
   * Default proofmeter.read; "proofmeter.read proofmeter.pay" while hosted payments are enabled.
   */
  challengeScope?: string;
}

export interface VerifiedIdentity {
  principal: string;
  issuer: string;
  subject: string;
  scopes: ReadonlySet<string>;
  clientId: string;
  expiresAt: number;
}

/** Missing or structurally invalid bearer: decided without cryptography. */
export class BearerShapeError extends Error {
  constructor(readonly kind: "missing" | "malformed") {
    super(kind);
  }
}

export function challenge(
  cfg: Pick<AuthConfig, "resourceMetadataUrl">,
  error?: string,
  scope?: string,
): string {
  const parts = [`Bearer resource_metadata="${cfg.resourceMetadataUrl}"`];
  if (error) parts.push(`error="${error}"`);
  if (scope) parts.push(`scope="${scope}"`);
  return parts.join(", ");
}

const invalidToken = (cfg: AuthConfig, internal: string) =>
  new RemoteError(401, "invalid_token", internal, {
    "WWW-Authenticate": challenge(cfg, "invalid_token", cfg.challengeScope ?? REQUIRED_SCOPE),
  });

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/** Extracts the compact JWS without any cryptography. Throws BearerShapeError. */
export function extractBearer(header: string | string[] | undefined): string {
  if (header === undefined || header === "") throw new BearerShapeError("missing");
  if (Array.isArray(header) || header.length > MAX_TOKEN_CHARS + 7) throw new BearerShapeError("malformed");
  const m = BEARER_RE.exec(header);
  if (!m) throw new BearerShapeError("malformed");
  const token = m[1] as string;
  try {
    const h = decodeProtectedHeader(token);
    if (typeof h.alg !== "string" || !(ALLOWED_ALGS as readonly string[]).includes(h.alg))
      throw new BearerShapeError("malformed");
  } catch {
    throw new BearerShapeError("malformed");
  }
  return token;
}

const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * RFC 6749 §3.3: `scope` is a string of space-delimited, case-sensitive tokens. Strict: a non-string,
 * an empty string, leading/trailing/doubled spaces, any other whitespace or a character outside the
 * scope-token set is malformed. Membership is exact (Set), never a substring or prefix test.
 */
export function parseScope(v: unknown): Set<string> {
  if (typeof v !== "string" || v.length === 0) throw new Error("scope must be a non-empty string");
  const parts = v.split(" ");
  for (const p of parts) if (!SCOPE_TOKEN_RE.test(p)) throw new Error("malformed scope token");
  return new Set(parts);
}

/**
 * Verifies a bearer token: signature (JWKS), algorithm allowlist, issuer, audience, required iat/exp/sub,
 * a server-side lifetime ceiling of 900 s independent of IdP configuration, and exact scope membership.
 */
export async function verifyAccessToken(token: string, cfg: AuthConfig): Promise<VerifiedIdentity> {
  const now = cfg.now ? cfg.now() : Math.floor(Date.now() / 1000);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, cfg.jwks, {
      issuer: cfg.issuer,
      audience: cfg.audience,
      algorithms: [...ALLOWED_ALGS],
      requiredClaims: ["iat", "exp", "sub"],
      clockTolerance: CLOCK_SKEW_SEC,
      currentDate: new Date(now * 1000),
    }));
  } catch (e) {
    if (e instanceof joseErrors.JWKSTimeout || e instanceof joseErrors.JWKSInvalid)
      throw new RemoteError(503, "temporarily_unavailable", `jwks: ${e.code}`);
    // only a genuine network failure fetching the JWKS is an outage (503, not charged to the client);
    // every other failure is the token's fault (401, charged to the auth-failure bucket)
    if (e instanceof TypeError && e.message === "fetch failed")
      throw new RemoteError(503, "temporarily_unavailable", `jwks fetch: ${e.message}`);
    throw invalidToken(cfg, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  }
  const { iat, exp, nbf, sub, iss } = payload;
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw invalidToken(cfg, "iat missing");
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw invalidToken(cfg, "exp missing");
  if (iat > now + CLOCK_SKEW_SEC) throw invalidToken(cfg, "iat in the future");
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > now + CLOCK_SKEW_SEC))
    throw invalidToken(cfg, "nbf in the future");
  if (exp <= now - CLOCK_SKEW_SEC) throw invalidToken(cfg, "expired");
  if (exp - iat > MAX_LIFETIME_SEC) throw invalidToken(cfg, `lifetime ${exp - iat}s > ${MAX_LIFETIME_SEC}s`);
  if (exp > now + MAX_LIFETIME_SEC + CLOCK_SKEW_SEC)
    throw invalidToken(cfg, "exp beyond the absolute ceiling");
  if (typeof sub !== "string" || sub.length === 0 || sub.length > 256) throw invalidToken(cfg, "sub missing");
  if (typeof iss !== "string" || iss.includes("|")) throw invalidToken(cfg, "iss invalid");
  const cid = typeof payload.azp === "string" ? payload.azp : payload.client_id;
  if (typeof cid !== "string" || !cfg.clientIds.has(cid)) throw invalidToken(cfg, "client not allowlisted");
  let scopes: Set<string>;
  try {
    scopes = parseScope(payload.scope);
  } catch (e) {
    throw invalidToken(cfg, `scope: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!scopes.has(REQUIRED_SCOPE))
    throw new RemoteError(403, "insufficient_scope", "scope lacks proofmeter.read", {
      "WWW-Authenticate": challenge(cfg, "insufficient_scope", cfg.challengeScope ?? REQUIRED_SCOPE),
    });
  return { principal: `${iss}|${sub}`, issuer: iss, subject: sub, scopes, clientId: cid, expiresAt: exp };
}
