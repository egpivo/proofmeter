#!/usr/bin/env node
/**
 * ProofMeter local serving (L0): Tenant API (8404) -> Provider API (8402, multi-tenant) -> Dashboard (5173).
 *
 *   node deploy/local/proofmeter-local.mjs check   validate env file, data directories and permissions
 *   node deploy/local/proofmeter-local.mjs start   check, then start the three services in order
 *   node deploy/local/proofmeter-local.mjs status  pid + health of each service
 *   node deploy/local/proofmeter-local.mjs stop    SIGTERM (then SIGKILL after 10 s) in reverse order
 *   node deploy/local/proofmeter-local.mjs backup  consistent online copies (VACUUM INTO) of the databases
 *
 * Data root: $PROOFMETER_LOCAL_ROOT (default ~/.proofmeter-local), separate from any other ProofMeter data.
 * Environment: <root>/local.env (mode 0600; template deploy/local/proofmeter-local.env.example). Values are
 * never printed. Nothing here signs, deploys or sends a transaction; Auth0 JWT verification is never bypassed.
 * Same process shape as the VPS: each service is its own process bound to 127.0.0.1, all state in the root.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ROOT = resolve(process.env.PROOFMETER_LOCAL_ROOT ?? join(homedir(), ".proofmeter-local"));
const ENV_FILE = join(ROOT, "local.env");
const DIRS = {
  tenant: join(ROOT, "tenant"),
  index: join(ROOT, "tenant", "index"),
  provider: join(ROOT, "provider"),
  run: join(ROOT, "run"),
  backups: join(ROOT, "backups"),
};
const DB = {
  registry: join(DIRS.tenant, "tenants.sqlite"),
  provider: join(DIRS.provider, "provider.sqlite"),
  ops: join(DIRS.provider, "ops.sqlite"),
  disagreements: join(DIRS.provider, "disagreements.sqlite"),
};
const ORIGIN = "http://localhost:5173";
const PORTS = { tenant: 8404, provider: 8402, dashboard: 5173 };
const HEALTH = {
  tenant: `http://127.0.0.1:${PORTS.tenant}/api/health`,
  provider: `http://127.0.0.1:${PORTS.provider}/health`,
  dashboard: `${ORIGIN}/`,
};
const ORDER = ["tenant", "provider", "dashboard"];
const REQUIRED = [
  "AUTH0_ISSUER",
  "AUTH0_AUDIENCE",
  "SIWE_DOMAIN",
  "SIWE_URI",
  "VITE_AUTH0_DOMAIN",
  "VITE_AUTH0_CLIENT_ID",
  "VITE_AUTH0_AUDIENCE",
  "VITE_CHAIN_ID",
];
/** Only these keys are read from local.env; anything else is refused (no stray signing/demo settings). */
const ALLOWED = new Set([...REQUIRED, "PROOFMETER_RPC_URL", "SYNC_INTERVAL_SEC", "NODE_EXTRA_CA_CERTS"]);

class LocalError extends Error {}
const fail = (m) => {
  throw new LocalError(m);
};
const modeOf = (p) => statSync(p).mode & 0o777;
const isPrivate = (m) => (m & 0o007) === 0 && (m & 0o020) === 0;

function parseEnvFile() {
  if (!existsSync(ENV_FILE))
    fail(`${ENV_FILE} not found. Copy deploy/local/proofmeter-local.env.example there (chmod 600) and fill it in.`);
  if ((modeOf(ENV_FILE) & 0o077) !== 0) fail(`${ENV_FILE} must be mode 0600 (it may hold tenant identifiers)`);
  const env = {};
  for (const [i, raw] of readFileSync(ENV_FILE, "utf8").split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) fail(`${ENV_FILE}:${i + 1}: expected KEY=value`);
    if (!ALLOWED.has(m[1])) fail(`${ENV_FILE}:${i + 1}: ${m[1]} is not a local-serving setting`);
    env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return env;
}

/** Consistency checks only; never prints a value. */
function validateEnv(env) {
  const problems = [];
  for (const k of REQUIRED) if (!env[k] || /<|>|CHANGE_ME/.test(env[k])) problems.push(`${k} is missing or a placeholder`);
  if (problems.length) fail(`local.env incomplete:\n  - ${problems.join("\n  - ")}`);
  let issuer;
  try {
    issuer = new URL(env.AUTH0_ISSUER);
  } catch {
    fail("AUTH0_ISSUER is not a URL");
  }
  if (issuer.protocol !== "https:") fail("AUTH0_ISSUER must be https");
  if (!env.AUTH0_ISSUER.endsWith("/")) fail("AUTH0_ISSUER must end with '/' (exact issuer string)");
  if (`https://${env.VITE_AUTH0_DOMAIN}/` !== env.AUTH0_ISSUER)
    fail("VITE_AUTH0_DOMAIN must be the AUTH0_ISSUER host (issuer = https://<domain>/)");
  if (env.VITE_AUTH0_AUDIENCE !== env.AUTH0_AUDIENCE) fail("VITE_AUTH0_AUDIENCE must equal AUTH0_AUDIENCE");
  if (env.VITE_CHAIN_ID !== "44005") fail("VITE_CHAIN_ID must be 44005 (the Dashboard pins the Aevum vault identity)");
  if (env.SIWE_URI !== ORIGIN) fail(`SIWE_URI must be the Dashboard origin ${ORIGIN}`);
  if (env.SIWE_DOMAIN !== new URL(ORIGIN).host) fail(`SIWE_DOMAIN must be ${new URL(ORIGIN).host}`);
  if (env.NODE_EXTRA_CA_CERTS && !existsSync(env.NODE_EXTRA_CA_CERTS)) fail("NODE_EXTRA_CA_CERTS file not found");
}

/** Directories 0750 (created under umask 027); every existing database and sidecar must be private (F1). */
function checkData() {
  process.umask(0o027);
  if (!existsSync(ROOT)) mkdirSync(ROOT, { mode: 0o750 });
  for (const d of [ROOT, ...Object.values(DIRS)]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o750 });
    if ((modeOf(d) & 0o007) !== 0 || (modeOf(d) & 0o020) !== 0)
      fail(`${d} has mode ${modeOf(d).toString(8)}; expected 0750 or stricter`);
  }
  for (const db of Object.values(DB))
    for (const s of ["", "-journal", "-wal", "-shm"]) {
      const p = `${db}${s}`;
      if (existsSync(p) && !isPrivate(modeOf(p))) fail(`${p} has mode ${modeOf(p).toString(8)}; chmod 640 it deliberately`);
    }
  for (const p of [join(REPO, "packages/tenant/dist/main.js"), join(REPO, "packages/provider-api/dist/server.js")])
    if (!existsSync(p)) fail(`${p} missing: run pnpm -r --filter @proofmeter/shared --filter @proofmeter/tenant --filter @proofmeter/provider-api build`);
}

/** Exact environment per service: nothing inherited except PATH/HOME. */
function serviceEnv(name, env) {
  const base = { PATH: process.env.PATH ?? "", HOME: homedir(), NODE_ENV: "production" };
  if (env.NODE_EXTRA_CA_CERTS) base.NODE_EXTRA_CA_CERTS = env.NODE_EXTRA_CA_CERTS;
  if (name === "tenant")
    return {
      ...base,
      PORT: String(PORTS.tenant),
      TENANT_DATA_DIR: DIRS.tenant,
      AUTH0_ISSUER: env.AUTH0_ISSUER,
      AUTH0_AUDIENCE: env.AUTH0_AUDIENCE,
      SIWE_DOMAIN: env.SIWE_DOMAIN,
      SIWE_URI: env.SIWE_URI,
      PROOFMETER_TRUSTED_PROXIES: "127.0.0.1", // the Vite dev proxy (Caddy on the VPS)
      ...(env.PROOFMETER_RPC_URL ? { PROOFMETER_RPC_URL: env.PROOFMETER_RPC_URL } : {}),
      ...(env.SYNC_INTERVAL_SEC ? { SYNC_INTERVAL_SEC: env.SYNC_INTERVAL_SEC } : {}),
    };
  if (name === "provider")
    return {
      ...base,
      PORT: String(PORTS.provider),
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: DB.registry,
      PROVIDER_DB: DB.provider,
      OPS_DB: DB.ops,
      DISAGREEMENT_DB: DB.disagreements,
    };
  return {
    ...base,
    NODE_ENV: "development",
    TENANT_API_URL: `http://127.0.0.1:${PORTS.tenant}`, // Vite proxies /api and /ops: same origin for the browser
    VITE_AUTH0_DOMAIN: env.VITE_AUTH0_DOMAIN,
    VITE_AUTH0_CLIENT_ID: env.VITE_AUTH0_CLIENT_ID,
    VITE_AUTH0_AUDIENCE: env.VITE_AUTH0_AUDIENCE,
    VITE_CHAIN_ID: env.VITE_CHAIN_ID,
  };
}

const COMMAND = {
  tenant: { cwd: REPO, args: [join(REPO, "packages/tenant/dist/main.js")] },
  provider: { cwd: REPO, args: [join(REPO, "packages/provider-api/dist/server.js")] },
  dashboard: {
    cwd: join(REPO, "apps/dashboard"),
    args: [join(REPO, "apps/dashboard/node_modules/vite/bin/vite.js"), "--port", "5173", "--strictPort", "--host", "localhost"],
  },
};
const pidFile = (n) => join(DIRS.run, `${n}.pid`);
const logFile = (n) => join(DIRS.run, `${n}.log`);
const readPid = (n) => (existsSync(pidFile(n)) ? Number(readFileSync(pidFile(n), "utf8")) : undefined);
const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const healthy = async (n) =>
  fetch(HEALTH[n], { signal: AbortSignal.timeout(2000) })
    .then((r) => r.ok)
    .catch(() => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startOne(n, env) {
  if (alive(readPid(n))) fail(`${n} already running (pid ${readPid(n)}); run stop first`);
  if (await healthy(n)) fail(`port ${PORTS[n]} already answers; another process is using it`);
  const out = openSync(logFile(n), "a", 0o640);
  const c = COMMAND[n];
  const child = spawn(process.execPath, c.args, {
    cwd: c.cwd,
    env: serviceEnv(n, env),
    detached: true,
    stdio: ["ignore", out, out],
  });
  closeSync(out);
  writeFileSync(pidFile(n), String(child.pid), { mode: 0o640 });
  child.unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!alive(child.pid)) fail(`${n} exited during startup; see ${logFile(n)}`);
    if (await healthy(n)) return child.pid;
    await sleep(300);
  }
  fail(`${n} did not become healthy within 30 s; see ${logFile(n)}`);
}

async function stopOne(n) {
  const pid = readPid(n);
  if (alive(pid)) {
    process.kill(-pid, "SIGTERM"); // the whole process group (Vite spawns workers)
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(200);
    if (alive(pid)) process.kill(-pid, "SIGKILL");
  }
  rmSync(pidFile(n), { force: true });
  return pid;
}

async function status() {
  for (const n of ORDER) {
    const pid = readPid(n);
    console.log(`${n.padEnd(9)} port ${PORTS[n]}  pid ${alive(pid) ? pid : "-"}  health ${(await healthy(n)) ? "ok" : "down"}`);
  }
}

function backup() {
  const dest = join(DIRS.backups, new Date().toISOString().replaceAll(":", "-"));
  mkdirSync(dest, { recursive: true, mode: 0o750 });
  for (const [k, p] of Object.entries(DB)) {
    if (!existsSync(p)) continue;
    const db = new DatabaseSync(p, { readOnly: true });
    const target = join(dest, `${k}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); // transactionally consistent, safe while running
    db.close();
    chmodSync(target, 0o640);
    console.log(`backed up ${k}`);
  }
  console.log(`backup: ${dest}  (per-vault indexes are rebuildable from chain and not copied)`);
}

async function main() {
  const cmd = process.argv[2];
  process.umask(0o027);
  if (cmd === "check") {
    validateEnv(parseEnvFile());
    checkData();
    console.log(`ok: ${ENV_FILE} valid, data root ${ROOT} private`);
  } else if (cmd === "start") {
    const env = parseEnvFile();
    validateEnv(env);
    checkData();
    const started = [];
    try {
      for (const n of ORDER) {
        const pid = await startOne(n, env);
        started.push(n);
        console.log(`${n} healthy (pid ${pid})`);
      }
    } catch (e) {
      for (const n of started.reverse()) await stopOne(n);
      throw e;
    }
    console.log(`\nDashboard  ${ORIGIN}/   (demo: ${ORIGIN}/?view=demo)`);
    console.log(`Tenant API http://127.0.0.1:${PORTS.tenant}  (browser reaches it same-origin via ${ORIGIN}/api, /ops)`);
    console.log(`Provider   http://127.0.0.1:${PORTS.provider}  (multi-tenant; Codex PROOFMETER_PROVIDER_URL)`);
    console.log(`Data       ${ROOT}   logs ${DIRS.run}`);
  } else if (cmd === "stop") {
    for (const n of [...ORDER].reverse()) console.log(`${n} ${(await stopOne(n)) ? "stopped" : "not running"}`);
  } else if (cmd === "status") {
    await status();
  } else if (cmd === "backup") {
    backup();
  } else {
    console.log("usage: proofmeter-local.mjs check|start|status|stop|backup");
    process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(e instanceof LocalError ? `refusing: ${e.message}` : e);
  process.exit(1);
});
