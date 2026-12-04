/**
 * Plugin-only environment isolation. Not used by Owner per-run MCP (`--mcp-config`).
 * Claude and fallback-A plugin launches are read-only. Codex may opt into plugin_session
 * with its own keystore session signer; the Owner key is never configured or read.
 * Does not mkdir ~/.proofmeter and does not create session bindings.
 * SQLite files stay under Owner-precreated ~/.proofmeter/plugin-data/<runtime>/ (mode 0700).
 * The canonical session registry is ~/.proofmeter/sessions (existing binding only).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const MIN_NODE = { major: 22, minor: 13, patch: 0 };

const SIGNING_KEYS = [
  "PROOFMETER_ENABLE_LIVE_SIGNING",
  "PROOFMETER_SIGNER",
  "PROOFMETER_KEYSTORE_PATH",
  "PROOFMETER_KEYSTORE_PASSWORD_FILE",
  "PROOFMETER_MAX_PAYMENT_RAW",
  "PROOFMETER_MAX_FEE_WEI",
  // set only from the Plugin Data session.json (never inherited): see readSessionFile
  "PROOFMETER_MAX_SIGNATURES_PER_PROCESS",
];

const TENANT_KEYS = ["PROOFMETER_TENANT_VAULT", "PROOFMETER_TENANT_OWNER"];
const PLACEHOLDER = /\$\{/;
const ADDR = /^0x[a-fA-F0-9]{40}$/;
const SIDECARS = ["-wal", "-shm", "-journal"];

export function nodeMeetsMinimum(version = process.versions.node) {
  const [a, b, c] = version.split(".").map((n) => Number.parseInt(n, 10));
  if (a > MIN_NODE.major) return true;
  if (a < MIN_NODE.major) return false;
  if (b > MIN_NODE.minor) return true;
  if (b < MIN_NODE.minor) return false;
  return (c || 0) >= MIN_NODE.patch;
}

function stripPlaceholders(env, keys) {
  for (const key of keys) {
    const v = env[key];
    if (v === undefined || v === "" || PLACEHOLDER.test(v)) delete env[key];
  }
}

function pluginRoots(env) {
  const roots = [];
  for (const k of ["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT"]) {
    if (env[k] && isAbsolute(env[k]) && !PLACEHOLDER.test(env[k])) roots.push(env[k]);
  }
  return roots;
}

export function pluginDataDir(home, runtime) {
  return join(home, ".proofmeter", "plugin-data", runtime);
}

export function canonicalSessionRegistry(home) {
  return join(home, ".proofmeter", "sessions");
}

function insideReal(rootReal, candidate) {
  const rel = relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function ownerUid() {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function assertOwnerUid(st, path) {
  const uid = ownerUid();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`proofmeter plugin: ${path} must be owned by the plugin process uid ${uid}`);
  }
}

/** Fail closed if any path component under `stopAt` (typically $HOME) is a symlink. */
export function assertNoSymlinkAncestors(path, stopAt) {
  const stop = resolve(stopAt);
  let cur = resolve(path);
  for (;;) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur || cur === stop) break;
      cur = parent;
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`proofmeter plugin: path must not include a symlink (${cur})`);
    }
    if (cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function requireExistingDir(dir, label, { mode700 = false, home } = {}) {
  assertNoSymlinkAncestors(dir, home ?? dirname(dir));
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new Error(
      `proofmeter plugin: ${label} ${dir} does not exist. Owner must mkdir -m 700 ${dir} before starting the plugin.`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(`proofmeter plugin: ${label} must not be a symlink (${dir})`);
  }
  if (!st.isDirectory()) {
    throw new Error(`proofmeter plugin: ${label} must be a directory (${dir})`);
  }
  if (mode700 && (st.mode & 0o777) !== 0o700) {
    throw new Error(`proofmeter plugin: ${label} must be mode 0700 (${dir})`);
  }
  assertOwnerUid(st, dir);
  return realpathSync(dir);
}

function assertSqliteLeaf(label, path) {
  if (!existsSync(path)) return;
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new Error(`proofmeter plugin: ${label} must not be a symlink (${path})`);
  }
  if (st.isFile() && st.nlink > 1) {
    throw new Error(`proofmeter plugin: ${label} must not be a hardlink (${path})`);
  }
  assertOwnerUid(st, path);
}

function assertSqliteSidecars(label, path) {
  assertSqliteLeaf(label, path);
  for (const suffix of SIDECARS) {
    assertSqliteLeaf(`${label}${suffix}`, `${path}${suffix}`);
  }
}

/**
 * Journals and ledger must be absolute, inside the Owner-precreated plugin-data directory,
 * not under PLUGIN_ROOT, and must not be symlinks or hardlink escapes (including WAL/SHM).
 */
export function assertPluginStorePath(label, path, dataRootReal, env, home) {
  if (!path) throw new Error(`proofmeter plugin: ${label} is missing`);
  if (!isAbsolute(path) || PLACEHOLDER.test(path)) {
    throw new Error(
      `proofmeter plugin: ${label} must be an absolute path inside ${dataRootReal} (Owner-precreated plugin-data)`,
    );
  }
  const resolved = resolve(path);
  assertNoSymlinkAncestors(dirname(resolved), home ?? dirname(resolved));
  for (const root of pluginRoots(env)) {
    const rel = relative(resolve(root), resolved);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      throw new Error(`proofmeter plugin: ${label} must not be inside the plugin directory ${root}`);
    }
  }
  const parent = dirname(resolved);
  let parentSt;
  try {
    parentSt = lstatSync(parent);
  } catch {
    throw new Error(
      `proofmeter plugin: ${label} parent directory ${parent} does not exist (plugin will not create it)`,
    );
  }
  if (parentSt.isSymbolicLink()) {
    throw new Error(`proofmeter plugin: ${label} parent must not be a symlink (${parent})`);
  }
  if (!parentSt.isDirectory()) {
    throw new Error(`proofmeter plugin: ${label} parent must be a directory (${parent})`);
  }
  const parentReal = realpathSync(parent);
  if (!insideReal(dataRootReal, parentReal)) {
    throw new Error(`proofmeter plugin: ${label} must stay inside ${dataRootReal}`);
  }
  const candidate = join(parentReal, basename(resolved));
  if (!insideReal(dataRootReal, candidate)) {
    throw new Error(`proofmeter plugin: ${label} must stay inside ${dataRootReal}`);
  }
  assertSqliteSidecars(label, candidate);
  assertSqliteSidecars(label, resolved);
  return candidate;
}

export function readSessionFile(file, expectedRuntime) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `proofmeter plugin: session file not readable at ${file}. Write {"runtime":"${expectedRuntime}","sessionAddress":"0x…"} with the Owner-created public address only.`,
    );
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error("proofmeter plugin: session file is not JSON");
  }
  if (j.runtime !== undefined && j.runtime !== expectedRuntime) {
    throw new Error(`proofmeter plugin: session file runtime ${j.runtime} does not match ${expectedRuntime}`);
  }
  const addr = j.sessionAddress ?? j.session_address;
  if (typeof addr !== "string" || !ADDR.test(addr)) {
    throw new Error(
      "proofmeter plugin: session file must contain public sessionAddress (0x + 40 hex), no secrets",
    );
  }
  for (const k of Object.keys(j)) {
    if (/key|password|secret|private/i.test(k)) {
      throw new Error("proofmeter plugin: session file must not contain secret fields");
    }
  }
  const mcpDb = typeof (j.mcpDb ?? j.mcp_db) === "string" ? (j.mcpDb ?? j.mcp_db) : undefined;
  const opsDb = typeof (j.opsDb ?? j.ops_db) === "string" ? (j.opsDb ?? j.ops_db) : undefined;
  // Multi-tenant (Model A): the reviewer's own PolicyVault and its proven Owner, both public addresses.
  // Both or neither; all three addresses must be distinct. Never keys.
  const vault = j.vaultAddress;
  const owner = j.ownerAddress;
  if ((vault === undefined) !== (owner === undefined)) {
    throw new Error("proofmeter plugin: session file needs both vaultAddress and ownerAddress, or neither");
  }
  if (vault !== undefined) {
    if (typeof vault !== "string" || !ADDR.test(vault) || typeof owner !== "string" || !ADDR.test(owner)) {
      throw new Error("proofmeter plugin: vaultAddress and ownerAddress must be public 0x addresses");
    }
    const all = [addr, vault, owner].map((a) => a.toLowerCase());
    if (new Set(all).size !== 3) {
      throw new Error("proofmeter plugin: sessionAddress, vaultAddress and ownerAddress must all differ");
    }
    // a multi-tenant descriptor must be the complete v2 form for Aevum (legacy single-vault form unchanged)
    if (j.schema !== "proofmeter.codex-session/v2") {
      throw new Error('proofmeter plugin: a tenant descriptor needs schema "proofmeter.codex-session/v2"');
    }
    if (j.chainId !== 44005) {
      throw new Error("proofmeter plugin: a tenant descriptor needs chainId 44005");
    }
  }
  // Optional Owner-set demo fuse: at most this many payment signatures per MCP process (positive integer)
  const fuse = j.maxSignaturesPerProcess;
  if (fuse !== undefined && !(Number.isInteger(fuse) && fuse >= 1 && fuse <= 1000)) {
    throw new Error("proofmeter plugin: maxSignaturesPerProcess must be an integer from 1 to 1000");
  }
  const providerUrl = j.providerUrl === undefined ? undefined : parseProviderUrl(j.providerUrl);
  return { addr, mcpDb, opsDb, vault, owner, maxSignaturesPerProcess: fuse, providerUrl };
}

/**
 * Optional hosted Provider origin from session.json. HTTPS only; no credentials, query or fragment; the path
 * must be empty or "/". Returns the normalized origin. Errors never echo the value.
 */
export function parseProviderUrl(raw) {
  const bad = () =>
    new Error(
      "proofmeter plugin: providerUrl must be an https:// origin without credentials, path, query or fragment",
    );
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || /[\s?#@\\]/.test(raw)) throw bad();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw bad();
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/")
    throw bad();
  return u.origin;
}

/**
 * Mutates `env` in place. Returns the public session address.
 * Does not read key material, create ~/.proofmeter, or create session bindings.
 */
export function isolatePluginEnv(env, { runtime, home = osHomedir(), pluginRoot } = {}) {
  if (runtime !== "claude" && runtime !== "codex") {
    throw new Error("proofmeter plugin: runtime must be claude or codex");
  }
  const paymentFlag = env.PROOFMETER_PLUGIN_PAYMENT;
  if (paymentFlag !== undefined && paymentFlag !== "0" && paymentFlag !== "1") {
    throw new Error("proofmeter plugin: PROOFMETER_PLUGIN_PAYMENT must be 0 or 1");
  }
  if (runtime === "claude" && paymentFlag === "1") {
    throw new Error("proofmeter plugin: Claude plugin is read-only; only Codex supports plugin_session");
  }
  const codexPayment = runtime === "codex" && paymentFlag === "1";
  delete env.PROOFMETER_PLUGIN_PAYMENT;

  if (pluginRoot !== undefined) {
    if (!isAbsolute(pluginRoot)) throw new Error("proofmeter plugin: PLUGIN_ROOT must be absolute");
    env.PLUGIN_ROOT = resolve(pluginRoot);
  }
  if (env.PLUGIN_ROOT && (!isAbsolute(env.PLUGIN_ROOT) || PLACEHOLDER.test(env.PLUGIN_ROOT))) {
    throw new Error("proofmeter plugin: PLUGIN_ROOT must be an absolute resolved path");
  }

  env.PROOFMETER_RUNTIME = runtime;
  for (const key of SIGNING_KEYS) delete env[key];
  // tenant vault identity may only come from the Plugin Data session.json (set below), never the environment
  for (const key of TENANT_KEYS) delete env[key];
  const keep = [
    "PROOFMETER_SESSION_ADDRESS",
    "PROOFMETER_PLUGIN_SESSION_FILE",
    "PROOFMETER_PROVIDER_URL",
    "PROOFMETER_NETWORK_JSON",
    "MCP_DB",
    "OPS_DB",
    "PROOFMETER_DISAGREEMENT_DB",
    "PROOFMETER_SESSION_REGISTRY_DIR",
  ];
  stripPlaceholders(env, keep);

  const dataDir = pluginDataDir(home, runtime);
  const dataRootReal = requireExistingDir(dataDir, "plugin-data directory", { mode700: true, home });
  const registryLogical = canonicalSessionRegistry(home);
  if (env.PROOFMETER_SESSION_REGISTRY_DIR) {
    const given = env.PROOFMETER_SESSION_REGISTRY_DIR;
    const same = (() => {
      try {
        if (existsSync(given) && existsSync(registryLogical))
          return realpathSync(given) === realpathSync(registryLogical);
      } catch {
        /* compare resolved paths */
      }
      return resolve(given) === resolve(registryLogical);
    })();
    if (!same) {
      throw new Error(
        `proofmeter plugin: PROOFMETER_SESSION_REGISTRY_DIR must be the canonical registry ${registryLogical} (one session → one binding). The plugin will not use a second registry.`,
      );
    }
  }
  env.PROOFMETER_SESSION_REGISTRY_DIR = requireExistingDir(registryLogical, "canonical session registry", {
    mode700: false,
    home,
  });

  let addr = env.PROOFMETER_SESSION_ADDRESS;
  let fromFile;
  if (codexPayment) {
    const file = env.PROOFMETER_PLUGIN_SESSION_FILE;
    if (!file || !isAbsolute(file) || PLACEHOLDER.test(file) || basename(file) !== "session.json") {
      throw new Error(
        "proofmeter plugin: Codex payment mode requires the expanded ${PLUGIN_DATA}/session.json path",
      );
    }
    fromFile = readSessionFile(file, "codex");
    if (addr && (!ADDR.test(addr) || addr.toLowerCase() !== fromFile.addr.toLowerCase())) {
      throw new Error(
        "proofmeter plugin: environment session address does not match Plugin Data session.json",
      );
    }
    if (fromFile.mcpDb || fromFile.opsDb) {
      throw new Error(
        "proofmeter plugin: Codex Plugin Data session.json must contain only runtime and public sessionAddress",
      );
    }
    addr = fromFile.addr;
    if (fromFile.vault) {
      env.PROOFMETER_TENANT_VAULT = fromFile.vault;
      env.PROOFMETER_TENANT_OWNER = fromFile.owner;
    }
    env.MCP_DB = join(dataDir, "mcp-codex.sqlite");
    env.OPS_DB = join(dataDir, "ops-codex.sqlite");
    env.PROOFMETER_DISAGREEMENT_DB = join(dataDir, "disagreements-codex.sqlite");
  } else {
    if (addr && !ADDR.test(addr))
      throw new Error("proofmeter plugin: PROOFMETER_SESSION_ADDRESS must be a public 0x address");
    if (!addr) {
      const fromPluginData = env.PROOFMETER_PLUGIN_SESSION_FILE;
      const fallback = join(home, ".proofmeter", "plugin-sessions", `${runtime}.json`);
      const file = fromPluginData && isAbsolute(fromPluginData) ? fromPluginData : fallback;
      fromFile = readSessionFile(file, runtime);
      addr = fromFile.addr;
    }
    if (!env.MCP_DB && fromFile?.mcpDb) env.MCP_DB = fromFile.mcpDb;
    if (!env.OPS_DB && fromFile?.opsDb) env.OPS_DB = fromFile.opsDb;
  }

  if (!addr) throw new Error("proofmeter plugin: no public session address was resolved");
  env.PROOFMETER_SESSION_ADDRESS = addr;
  env.MCP_DB = assertPluginStorePath(
    "MCP_DB",
    env.MCP_DB ?? join(dataDir, `mcp-${runtime}.sqlite`),
    dataRootReal,
    env,
    home,
  );
  env.OPS_DB = assertPluginStorePath(
    "OPS_DB",
    env.OPS_DB ?? join(dataDir, `ops-${runtime}.sqlite`),
    dataRootReal,
    env,
    home,
  );
  env.PROOFMETER_DISAGREEMENT_DB = assertPluginStorePath(
    "PROOFMETER_DISAGREEMENT_DB",
    env.PROOFMETER_DISAGREEMENT_DB ?? join(dataDir, `disagreements-${runtime}.sqlite`),
    dataRootReal,
    env,
    home,
  );
  if (env.PROOFMETER_NETWORK_JSON && !isAbsolute(env.PROOFMETER_NETWORK_JSON)) {
    throw new Error("proofmeter plugin: PROOFMETER_NETWORK_JSON must be an absolute path");
  }

  // A session.json providerUrl always wins over an inherited PROOFMETER_PROVIDER_URL; absent, nothing changes
  // (the MCP server keeps its http://127.0.0.1:8402 default).
  if (fromFile?.providerUrl !== undefined) env.PROOFMETER_PROVIDER_URL = fromFile.providerUrl;

  for (const key of SIGNING_KEYS) delete env[key];
  if (codexPayment) {
    env.PROOFMETER_SIGNER = "keystore";
    env.PROOFMETER_CAPABILITY = "plugin_session";
    env.PROOFMETER_ENABLE_LIVE_SIGNING = "44005";
    env.PROOFMETER_KEYSTORE_PATH = join(home, ".foundry", "keystores", "pm-codex");
    env.PROOFMETER_KEYSTORE_PASSWORD_FILE = join(home, ".proofmeter", "secrets", "pm-codex.password");
    env.PROOFMETER_MAX_PAYMENT_RAW = "10000";
    env.PROOFMETER_MAX_FEE_WEI = "2000000000000000";
    if (fromFile?.maxSignaturesPerProcess !== undefined)
      env.PROOFMETER_MAX_SIGNATURES_PER_PROCESS = String(fromFile.maxSignaturesPerProcess);
  } else {
    env.PROOFMETER_SIGNER = "readonly";
    env.PROOFMETER_CAPABILITY = "plugin_readonly";
  }
  return addr;
}
