import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

/**
 * Auth0 access-token verification for the tenant Dashboard API. Signature (JWKS, RS256 only), issuer,
 * audience, required iat/exp/sub, 30 s clock skew, a server-side lifetime ceiling, and an optional exact
 * scope. The principal is `iss|sub` — never the email claim.
 */
export interface AuthConfig {
  /** Auth0 issuer, e.g. "https://your-tenant.us.auth0.com/" (exact string, trailing slash included). */
  issuer: string;
  /** Auth0 API identifier configured as the Dashboard audience. */
  audience: string;
  jwks: JWTVerifyGetKey;
  /** Maximum accepted exp - iat in seconds (default 3600). */
  maxLifetimeSec?: number;
  /** If set, the space-delimited `scope` claim must contain this exact token. */
  requiredScope?: string;
  now?: () => number;
}

export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly code: string,
  ) {
    super(code);
    this.name = "AuthError";
  }
}

export interface Principal {
  principal: string;
  issuer: string;
  subject: string;
}

const SKEW = 30;

/** Key-selection errors caused by the presented token (its header), not by the identity provider. */
const TOKEN_KEY_ERRORS = new Set([
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWS_INVALID",
  "ERR_JOSE_ALG_NOT_ALLOWED",
]);

export function remoteJwks(issuer: string): JWTVerifyGetKey {
  const u = new URL(".well-known/jwks.json", issuer.endsWith("/") ? issuer : `${issuer}/`);
  if (u.protocol !== "https:" || u.username || u.password)
    throw new Error("Auth0 issuer must be an https URL");
  return createRemoteJWKSet(u, { timeoutDuration: 5000, cooldownDuration: 30_000 });
}

export async function verifyAccessToken(header: string | undefined, c: AuthConfig): Promise<Principal> {
  const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header ?? "");
  if (!m || (header?.length ?? 0) > 8192) throw new AuthError(401, "unauthorized");
  const now = c.now ? c.now() : Math.floor(Date.now() / 1000);
  let payload: Record<string, unknown>;
  // T4: a failure to OBTAIN the key set (network error, timeout, non-200, malformed JWKS) is an outage of
  // the identity provider -> 503. Everything caused by the token itself (unknown kid, bad signature,
  // claims) stays 401. Only the key-set fetch is classified as infrastructure; nothing else is.
  let keySetUnavailable = false;
  const keys: JWTVerifyGetKey = async (h, t) => {
    try {
      return await c.jwks(h, t);
    } catch (e) {
      if (!TOKEN_KEY_ERRORS.has((e as { code?: string })?.code ?? "")) keySetUnavailable = true;
      throw e;
    }
  };
  try {
    ({ payload } = await jwtVerify(m[1] as string, keys, {
      issuer: c.issuer,
      audience: c.audience,
      algorithms: ["RS256"],
      requiredClaims: ["iat", "exp", "sub"],
      clockTolerance: SKEW,
      currentDate: new Date(now * 1000),
    }));
  } catch {
    if (keySetUnavailable) throw new AuthError(503, "auth_unavailable");
    throw new AuthError(401, "invalid_token");
  }
  const { iat, exp, sub, iss } = payload as { iat?: unknown; exp?: unknown; sub?: unknown; iss?: unknown };
  if (typeof iat !== "number" || typeof exp !== "number") throw new AuthError(401, "invalid_token");
  if (iat > now + SKEW) throw new AuthError(401, "invalid_token");
  const max = c.maxLifetimeSec ?? 3600;
  if (exp - iat > max || exp > now + max + SKEW) throw new AuthError(401, "invalid_token");
  if (typeof sub !== "string" || sub.length === 0 || sub.length > 256)
    throw new AuthError(401, "invalid_token");
  if (typeof iss !== "string" || iss.includes("|")) throw new AuthError(401, "invalid_token");
  if (c.requiredScope) {
    const scope = (payload as { scope?: unknown }).scope;
    if (typeof scope !== "string" || !scope.split(" ").includes(c.requiredScope))
      throw new AuthError(403, "insufficient_scope");
  }
  return { principal: `${iss}|${sub}`, issuer: iss, subject: sub };
}
