/**
 * One HTTP request into one app (Tenant API or Provider API) of the cloud backend. The body is read with the
 * app's own bodyLimit as a hard cap (src/body.ts); everything else (hooks, auth, CORS, errors) is the app's.
 */
import { readBodyCapped } from "./body.js";
import type { FastifyShim } from "./shims/fastify.js";

export async function handleRequest(app: FastifyShim, req: Request, peer: string): Promise<Response> {
  const u = new URL(req.url);
  const { body, tooLarge } = await readBodyCapped(req, app.bodyLimit);
  const r = await app.dispatch({
    method: req.method,
    url: u.pathname + u.search,
    headers: Object.fromEntries(req.headers),
    rawBody: body,
    remoteAddress: peer,
    bodyTooLarge: tooLarge,
  });
  const noBody = req.method === "HEAD" || r.statusCode === 204 || r.statusCode === 304;
  return new Response(noBody ? null : r.body, { status: r.statusCode, headers: r.headers });
}
