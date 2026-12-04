/**
 * Thin public router: every request goes to the single ProofMeterBackend Durable Object. The client address
 * is taken from Cloudflare (CF-Connecting-IP) and passed as the only X-Forwarded-For hop; any client-supplied
 * forwarding header is dropped, so the backend's trustProxy rule (trust the Worker only) yields the real
 * client address and nothing a client can spoof.
 */
import { type Env, ProofMeterBackend } from "./backend.js";

export { ProofMeterBackend };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const h = new Headers(req.headers);
    h.delete("x-forwarded-for");
    h.delete("forwarded");
    h.delete("x-real-ip");
    h.set("x-forwarded-for", req.headers.get("cf-connecting-ip") ?? "0.0.0.0");
    const stub = env.BACKEND.get(env.BACKEND.idFromName("proofmeter"));
    return stub.fetch(new Request(req.url, { method: req.method, headers: h, body: req.body }));
  },
};
