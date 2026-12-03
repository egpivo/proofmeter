#!/usr/bin/env node
/**
 * L0 acceptance run against the REAL local stack started by proofmeter-local.mjs (real Tenant API, real
 * Provider in multi-tenant mode, real Vite Dashboard), in a throwaway data root.
 *
 * Auth0 is not available to the agent, so this run uses a TEST-ONLY identity provider: an HTTPS JWKS endpoint
 * on localhost with a freshly generated RS256 key and self-signed certificate (trusted only by the spawned
 * services through NODE_EXTRA_CA_CERTS). The Tenant API's JWT verification is unchanged and fully exercised:
 * signature via remote JWKS, issuer, audience, lifetime. Nothing signs a transaction, deploys or calls a
 * wallet; no Provider request reaches the chain.
 *
 *   node deploy/local/l0-acceptance.mjs        (ports 5173, 8402, 8404 must be free)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const jose = createRequire(join(REPO, "packages/tenant/package.json"))("jose");
const LAUNCHER = join(REPO, "deploy/local/proofmeter-local.mjs");
const root = mkdtempSync(join(tmpdir(), "pm-l0-"));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const launcher = (cmd, extraEnv = {}) =>
  spawnSync(process.execPath, [LAUNCHER, cmd], {
    env: { ...process.env, PROOFMETER_LOCAL_ROOT: root, ...extraEnv },
    encoding: "utf8",
  });

// ---------------------------------------------------------------- test-only issuer (HTTPS JWKS)
execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
  "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  "-keyout", join(root, "issuer-tls.key"), "-out", join(root, "issuer-tls.crt"),
], { stdio: "ignore" });
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "l0", alg: "RS256", use: "sig" };
const issuerSrv = createServer(
  { key: readFileSync(join(root, "issuer-tls.key")), cert: readFileSync(join(root, "issuer-tls.crt")) },
  (req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
    } else {
      res.writeHead(404).end();
    }
  },
);
await new Promise((r) => issuerSrv.listen(0, "localhost", r));
const port = issuerSrv.address().port;
const ISS = `https://localhost:${port}/`;
const AUD = "https://l0-acceptance.invalid/api";
const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const token = (sub, o = {}) =>
  new jose.SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "l0" })
    .setIssuer(o.iss ?? ISS)
    .setAudience(o.aud ?? AUD)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(o.key ?? privateKey);

writeFileSync(
  join(root, "local.env"),
  [
    `AUTH0_ISSUER=${ISS}`,
    `AUTH0_AUDIENCE=${AUD}`,
    "SIWE_DOMAIN=localhost:5173",
    "SIWE_URI=http://localhost:5173",
    `VITE_AUTH0_DOMAIN=localhost:${port}`,
    "VITE_AUTH0_CLIENT_ID=l0-acceptance-test-client",
    `VITE_AUTH0_AUDIENCE=${AUD}`,
    "VITE_CHAIN_ID=44005",
    `NODE_EXTRA_CA_CERTS=${join(root, "issuer-tls.crt")}`,
    "SYNC_INTERVAL_SEC=3600",
  ].join("\n"),
  { mode: 0o600 },
);

const T = "http://127.0.0.1:8404";
const D = "http://localhost:5173";
const P = "http://127.0.0.1:8402";
const get = async (url, tok, headers = {}) => {
  const r = await fetch(url, { headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers } });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
};
const mode = (p) => (statSync(p).mode & 0o777).toString(8).padStart(4, "0");

try {
  // ---------------------------------------------------------------- invalid configurations are refused
  writeFileSync(join(root, "bad.env"), "");
  const badRoot = mkdtempSync(join(tmpdir(), "pm-l0-bad-"));
  writeFileSync(join(badRoot, "local.env"), readFileSync(join(root, "local.env"), "utf8").replace("VITE_CHAIN_ID=44005", "VITE_CHAIN_ID=31337"), { mode: 0o600 });
  const bad = spawnSync(process.execPath, [LAUNCHER, "check"], { env: { ...process.env, PROOFMETER_LOCAL_ROOT: badRoot }, encoding: "utf8" });
  check("launcher refuses an inconsistent env (chain 31337)", bad.status !== 0 && /VITE_CHAIN_ID must be 44005/.test(bad.stderr));
  rmSync(badRoot, { recursive: true, force: true });

  // ---------------------------------------------------------------- start
  const s = launcher("start");
  check("stack starts: Tenant API -> Provider (multi-tenant) -> Dashboard", s.status === 0, s.status === 0 ? "" : s.stderr.trim());
  if (s.status !== 0) throw new Error("start failed");
  check("Tenant API health", (await get(`${T}/api/health`)).status === 200);
  const ph = await get(`${P}/health`);
  check("Provider health", ph.status === 200);
  const provLog = readFileSync(join(root, "run/provider.log"), "utf8");
  check("Provider runs in multi-tenant mode", /multi-tenant/.test(provLog));

  // ---------------------------------------------------------------- Dashboard
  const page = await get(`${D}/`);
  check("Dashboard serves the app shell on http://localhost:5173", page.status === 200 && /<div id="root">/.test(page.text));
  const mainSrc = await get(`${D}/src/main.tsx`);
  check(
    "Dashboard entry routes ?view=demo -> DemoView, Auth0 config -> TenantApp (unchanged)",
    mainSrc.status === 200 && /view/.test(mainSrc.text) && /DemoView/.test(mainSrc.text) && /TenantApp/.test(mainSrc.text),
  );
  check("Dashboard ?view=demo is served without authentication", (await get(`${D}/?view=demo`)).status === 200);
  const envMod = await get(`${D}/@vite/env`);
  check("Dashboard dev server is up (Vite)", envMod.status === 200);

  // ---------------------------------------------------------------- auth (through the same-origin proxy)
  check("unauthenticated /api/me -> 401 (via Dashboard origin)", (await get(`${D}/api/me`)).status === 401);
  check("unauthenticated /ops/overview -> 401 (via Dashboard origin)", (await get(`${D}/ops/overview`)).status === 401);
  check("token signed by another key -> 401", (await get(`${D}/api/me`, await token("auth0|alice", { key: other }))).status === 401);
  check("wrong audience -> 401", (await get(`${D}/api/me`, await token("auth0|alice", { aud: "https://other" }))).status === 401);
  check("wrong issuer -> 401", (await get(`${D}/api/me`, await token("auth0|alice", { iss: "https://evil.invalid/" }))).status === 401);
  const alice = await token("auth0|alice");
  const bob = await token("auth0|bob");
  const meA = await get(`${D}/api/me`, alice);
  check("authenticated /api/me -> 200 (real JWKS verification)", meA.status === 200 && meA.json?.onboardingStep === "prove_owner", `step ${meA.json?.onboardingStep}`);
  const meB = await get(`${D}/api/me`, bob);
  check("two principals get two different tenants", meB.status === 200 && meB.json.tenant.tenantId !== meA.json.tenant.tenantId);
  const forced = await get(`${D}/api/me?tenantId=${meB.json.tenant.tenantId}&tenant=${meB.json.tenant.tenantId}`, alice, { "x-tenant-id": meB.json.tenant.tenantId });
  check("client-selected tenant is ignored (query + header)", forced.json?.tenant?.tenantId === meA.json.tenant.tenantId);
  const ops = await get(`${D}/ops/overview`, alice);
  check("tenant-scoped /ops/overview resolves the caller's own tenant (no vault yet -> 404 vault_not_registered)", ops.status === 404 && ops.json?.error === "vault_not_registered");
  const opsForced = await get(`${D}/ops/overview?vault=0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0`, alice);
  check("client-selected vault is ignored on /ops", opsForced.status === 404 && opsForced.json?.error === "vault_not_registered");
  check("unknown /ops route -> 404 (only the allow-listed read routes)", (await get(`${D}/ops/health`, alice)).status === 404);

  // ---------------------------------------------------------------- Provider multi-tenant behaviour (no chain)
  const q1 = await get(`${P}/v1/market-data/ETH`);
  check("Provider quote without vault/session -> 400 vault_and_session_required", q1.status === 400 && q1.json?.error === "vault_and_session_required");
  const q2 = await get(`${P}/v1/market-data/ETH`, undefined, {
    "x-proofmeter-vault": "0x1111111111111111111111111111111111111111",
    "x-proofmeter-session": "0x2222222222222222222222222222222222222222",
  });
  check("Provider refuses an unregistered vault from the real registry -> 403 unknown_vault", q2.status === 403 && q2.json?.error === "unknown_vault");

  // ---------------------------------------------------------------- databases and permissions
  const reg = join(root, "tenant/tenants.sqlite");
  const db = new DatabaseSync(reg, { readOnly: true });
  const jm = db.prepare("PRAGMA journal_mode").get().journal_mode;
  const tenants = db.prepare("SELECT count(*) AS n FROM tenants").get().n;
  db.close();
  check("Tenant Registry: intended path, journal DELETE, 0640", existsSync(reg) && jm === "delete" && mode(reg) === "0640", `${mode(reg)} ${jm}`);
  for (const f of ["provider.sqlite", "ops.sqlite", "disagreements.sqlite"]) {
    const p = join(root, "provider", f);
    check(`Provider ${f}: intended path, 0640`, existsSync(p) && mode(p) === "0640", existsSync(p) ? mode(p) : "missing");
  }
  for (const d of ["", "tenant", "tenant/index", "provider", "run"]) {
    const m = statSync(join(root, d)).mode & 0o777;
    check(`directory ${d || "<root>"} is 0750 or stricter`, (m & 0o027) === 0, mode(join(root, d)));
  }
  check("no WAL sidecars next to the registry", !existsSync(`${reg}-wal`) && !existsSync(`${reg}-shm`));

  // ---------------------------------------------------------------- restart keeps the registry
  const st = launcher("stop");
  check("clean shutdown", st.status === 0 && (await get(`${T}/api/health`).catch(() => ({ status: 0 }))).status !== 200);
  const s2 = launcher("start");
  check("restart", s2.status === 0, s2.status === 0 ? "" : s2.stderr.trim());
  const meA2 = await get(`${D}/api/me`, alice);
  check("Registry data survives restart (same tenant id)", meA2.json?.tenant?.tenantId === meA.json.tenant.tenantId);
  const bk = launcher("backup");
  check("online backup (VACUUM INTO) of registry + provider databases", bk.status === 0 && /backed up registry/.test(bk.stdout));
  launcher("stop");

  // ---------------------------------------------------------------- Provider refuses a missing / invalid registry
  const server = join(REPO, "packages/provider-api/dist/server.js");
  const prov = (registry) =>
    spawnSync(process.execPath, [server], {
      env: {
        PATH: process.env.PATH,
        PORT: "0",
        PROOFMETER_PROVIDER_MODE: "multi-tenant",
        PROOFMETER_TENANT_REGISTRY_DB: registry,
        PROVIDER_DB: join(root, "x/p.sqlite"),
        OPS_DB: join(root, "x/o.sqlite"),
        DISAGREEMENT_DB: join(root, "x/d.sqlite"),
      },
      encoding: "utf8",
      timeout: 15_000,
    });
  const missing = prov(join(root, "absent.sqlite"));
  check("Provider refuses a missing registry", missing.status !== 0 && /not found/.test(missing.stderr));
  writeFileSync(join(root, "garbage.sqlite"), "not a database", { mode: 0o640 });
  const garbage = prov(join(root, "garbage.sqlite"));
  check("Provider refuses an invalid registry", garbage.status !== 0 && /not readable|tenant registry/.test(garbage.stderr));
  const nomode = spawnSync(process.execPath, [server], { env: { PATH: process.env.PATH, PORT: "0" }, encoding: "utf8", timeout: 15_000 });
  check("Provider refuses to start without an explicit mode (no single-vault fallback)", nomode.status !== 0 && /PROOFMETER_PROVIDER_MODE is required/.test(nomode.stderr));
} finally {
  launcher("stop");
  issuerSrv.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed  (run ${randomUUID().slice(0, 8)}, data root ${root})`);
  if (process.env.L0_KEEP !== "1") rmSync(root, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
