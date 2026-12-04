import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * Methods the Tenant API serves (see api.ts: GET and POST routes only; HEAD is implied by GET).
 * The preflight answer never offers anything else.
 */
export const CORS_ALLOWED_METHODS = ["GET", "HEAD", "POST"] as const;
/** Request headers a browser may send cross-origin: the Auth0 bearer token and JSON bodies. */
export const CORS_ALLOWED_HEADERS = ["authorization", "content-type"] as const;
const MAX_AGE_SEC = 600;

/**
 * TENANT_CORS_ORIGINS: comma-separated exact browser origins allowed to call this API cross-origin, e.g.
 * `https://proofmeter.egpivo.dev`. Each entry must be an `https://` origin with no path, query, fragment,
 * credentials or wildcard. Unset or empty: CORS stays off (same-origin only, the local development setup).
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const out: string[] = [];
  for (const entry of raw.split(",").map((s) => s.trim())) {
    const bad = new Error(
      `invalid TENANT_CORS_ORIGINS entry ${JSON.stringify(entry)}: expected an exact https:// origin`,
    );
    // literal scheme prefix and no backslash BEFORE URL parsing: the WHATWG parser would otherwise repair
    // forms such as `https:host`, `https:/host` or `https:\\host` into a valid https origin
    if (entry === "" || entry.includes("*") || entry.includes("\\") || !entry.startsWith("https://"))
      throw bad;
    let u: URL;
    try {
      u = new URL(entry);
    } catch {
      throw bad;
    }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/")
      throw bad;
    if (/[?#@\s]/.test(entry)) throw bad;
    if (!out.includes(u.origin)) out.push(u.origin);
  }
  return out;
}

/**
 * Explicit, allowlist-only CORS. Registered before authentication so a preflight (which never carries the
 * token) is answered without one; every non-preflight request still goes through the unchanged auth hook.
 * - Allowed origin: echoed in Access-Control-Allow-Origin (never `*`); no Access-Control-Allow-Credentials,
 *   so browsers send no cookies (the API uses bearer tokens only).
 * - Any other Origin: 403 `origin_not_allowed`, before authentication or any handler.
 * - No Origin header (curl, server-to-server, same-origin GET): unchanged.
 * With an empty allowlist nothing is registered and behaviour is exactly as before.
 */
export function registerCors(app: FastifyInstance, origins: readonly string[]): void {
  if (origins.length === 0) return;
  const allowed = new Set(origins);
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("vary", "Origin");
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (!allowed.has(origin)) return reply.code(403).send({ error: "origin_not_allowed" });
    reply.header("access-control-allow-origin", origin);
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined) {
      const m = String(req.headers["access-control-request-method"]).toUpperCase();
      if (!(CORS_ALLOWED_METHODS as readonly string[]).includes(m))
        return reply.code(403).send({ error: "method_not_allowed" });
      const asked = String(req.headers["access-control-request-headers"] ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
      if (asked.some((h) => !(CORS_ALLOWED_HEADERS as readonly string[]).includes(h)))
        return reply.code(403).send({ error: "header_not_allowed" });
      reply
        .header("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
        .header("access-control-allow-methods", CORS_ALLOWED_METHODS.join(", "))
        .header("access-control-allow-headers", CORS_ALLOWED_HEADERS.join(", "))
        .header("access-control-max-age", String(MAX_AGE_SEC));
      return reply.code(204).send();
    }
  });
}
