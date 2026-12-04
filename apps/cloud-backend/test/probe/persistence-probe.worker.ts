// Redeployment persistence probe: the production ProofMeterBackend class with a synthetic-only side namespace.
// Deployed ONLY as the temporary "proofmeter-backend-probe" Worker (own Durable Object storage), never in prod.
import { ProofMeterBackend as Base, type Env } from "../../src/backend.js";
import { DatabaseSync } from "../../src/shims/sqlite.js";

let BOOT: string | undefined; // set on first request of an isolate; changes whenever the deployment is new

export class ProofMeterBackend extends Base {
  async fetch(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/__probe/")) return super.fetch(req);
    BOOT ??= crypto.randomUUID();
    const db = new DatabaseSync("/synthetic/probe.sqlite");
    db.exec(
      "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, written_boot TEXT NOT NULL)",
    );
    if (u.pathname === "/__probe/write") {
      db.prepare("INSERT OR REPLACE INTO kv (k, v, written_boot) VALUES (?, ?, ?)").run(
        String(u.searchParams.get("k")),
        String(u.searchParams.get("v")),
        BOOT,
      );
    }
    const rows = db.prepare("SELECT k, v, written_boot FROM kv ORDER BY k").all();
    // the backend's own stores exist in the same object (schemas created by the unchanged package code)
    const reg = new DatabaseSync("/proofmeter/tenant/tenants.sqlite", { readOnly: true });
    const tables = reg.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    return Response.json({
      boot: BOOT,
      build: (this.env as Env & { PROBE_BUILD?: string }).PROBE_BUILD,
      rows,
      registryTables: tables,
    });
  }
}

export default {
  fetch: (req: Request, env: Env) => env.BACKEND.get(env.BACKEND.idFromName("proofmeter")).fetch(req),
};
