#!/usr/bin/env node
/**
 * One-time, Owner-run setup of the local state the Codex plugin requires before payment mode can start
 * for a NEW session key (the plugin itself never creates ~/.proofmeter paths, journals or bindings).
 *
 *   node plugins/shared/bootstrap-session.mjs --descriptor <downloaded session.json> [--install <path>] [--dry-run]
 *
 * It:
 *  - validates the descriptor exactly as the plugin will (v2: sessionAddress, vaultAddress, ownerAddress,
 *    chainId 44005; public addresses only, no secret-looking fields);
 *  - creates ~/.proofmeter (0700), ~/.proofmeter/plugin-data/codex (0700) and ~/.proofmeter/sessions (0700);
 *  - creates an EMPTY payment journal mcp-codex.sqlite (O_EXCL, 0600) — an existing journal is kept untouched;
 *  - creates the session → journal binding with O_EXCL — an existing binding must already match;
 *  - optionally copies the descriptor to --install (Codex ${PLUGIN_DATA}/session.json), O_EXCL or identical;
 *  - only checks that the keystore and its password file EXIST. It never opens, reads or prints them.
 *
 * Nothing is overwritten, nothing is copied from another reviewer, and no network access is made.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertNoSymlinkAncestors,
  canonicalSessionRegistry,
  pluginDataDir,
  readSessionFile,
} from "./plugin-env.mjs";

const AEVUM_CHAIN_ID = 44005;

export function bootstrapCodexSession({
  descriptor,
  install,
  home = homedir(),
  dryRun = false,
  log = () => {},
}) {
  if (!descriptor) throw new Error("bootstrap: --descriptor <session.json> is required");
  const raw = readFileSync(descriptor, "utf8");
  const j = JSON.parse(raw);
  // bootstrap is only for multi-tenant sessions: the COMPLETE v2 descriptor is required
  if (j.schema !== "proofmeter.codex-session/v2")
    throw new Error(`bootstrap: descriptor schema must be proofmeter.codex-session/v2 (got ${j.schema})`);
  if (j.chainId !== AEVUM_CHAIN_ID)
    throw new Error(`bootstrap: descriptor chainId must be ${AEVUM_CHAIN_ID} (got ${j.chainId})`);
  const d = readSessionFile(descriptor, "codex"); // the plugin's own validation (addresses, no secrets)
  if (!d.vault)
    throw new Error("bootstrap: descriptor must name vaultAddress and ownerAddress (multi-tenant v2)");
  if (d.mcpDb || d.opsDb) throw new Error("bootstrap: a Codex descriptor must not name database paths");
  const session = d.addr.toLowerCase();

  const root = join(home, ".proofmeter");
  const data = pluginDataDir(home, "codex");
  const registry = canonicalSessionRegistry(home);
  const journal = join(data, "mcp-codex.sqlite");
  const binding = join(registry, `${session}.json`);
  const keystore = join(home, ".foundry", "keystores", "pm-codex");
  const password = join(root, "secrets", "pm-codex.password");
  const actions = [];

  for (const dir of [root, dirname(data), data, registry]) {
    assertNoSymlinkAncestors(dir, home);
    if (existsSync(dir)) {
      const st = lstatSync(dir);
      if (!st.isDirectory()) throw new Error(`bootstrap: ${dir} exists and is not a directory`);
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && st.uid !== uid)
        throw new Error(`bootstrap: ${dir} must be owned by uid ${uid}`);
      if (st.mode & 0o022)
        throw new Error(
          `bootstrap: ${dir} must not be group/world writable (fix it yourself: chmod go-w ${dir})`,
        );
      if (dir === data && (st.mode & 0o777) !== 0o700)
        throw new Error(`bootstrap: ${dir} must be mode 0700 (fix it yourself: chmod 700 ${dir})`);
      continue;
    }
    actions.push(`mkdir -m 700 ${dir}`);
    if (!dryRun) mkdirSync(dir, { mode: 0o700 });
  }

  if (existsSync(journal)) {
    const st = lstatSync(journal);
    if (!st.isFile() || st.nlink > 1)
      throw new Error(`bootstrap: ${journal} must be a regular, single-link file`);
    actions.push(`keep existing journal ${journal}`);
  } else {
    actions.push(`create empty journal ${journal} (0600)`);
    if (!dryRun) writeFileSync(journal, "", { flag: "wx", mode: 0o600 });
  }

  const canonical =
    dryRun && !existsSync(data) ? journal : join(realpathSync(dirname(journal)), basename(journal));
  if (existsSync(binding)) {
    const st = lstatSync(binding);
    if (st.isSymbolicLink()) throw new Error(`bootstrap: binding ${binding} must not be a symlink`);
    const bound = JSON.parse(readFileSync(binding, "utf8")).journal;
    if (bound !== canonical)
      throw new Error(
        `bootstrap: session ${session} is already bound to ${bound}; refusing to rebind to ${canonical}`,
      );
    actions.push(`keep existing binding ${binding}`);
  } else {
    actions.push(`bind ${session} -> ${canonical}`);
    if (!dryRun)
      writeFileSync(binding, `${JSON.stringify({ session, journal: canonical })}\n`, {
        flag: "wx",
        mode: 0o600,
      });
  }

  if (install) {
    const target = resolve(install);
    if (basename(target) !== "session.json")
      throw new Error("bootstrap: --install must point to .../session.json");
    if (existsSync(target)) {
      if (readFileSync(target, "utf8") !== raw)
        throw new Error(`bootstrap: ${target} exists with different content; refusing to overwrite`);
      actions.push(`keep identical ${target}`);
    } else {
      actions.push(`install descriptor -> ${target} (0600)`);
      if (!dryRun) writeFileSync(target, raw, { flag: "wx", mode: 0o600 });
    }
  }

  const missing = [keystore, password].filter((p) => !existsSync(p));
  for (const a of actions) log(`${dryRun ? "[dry-run] " : ""}${a}`);
  return {
    session: d.addr,
    vault: d.vault,
    owner: d.owner,
    journal: canonical,
    binding,
    keystorePresent: !missing.includes(keystore),
    passwordFilePresent: !missing.includes(password),
    actions,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  try {
    const r = bootstrapCodexSession({
      descriptor: opt("--descriptor"),
      install: opt("--install"),
      dryRun: args.includes("--dry-run"),
      log: (m) => console.error(m),
    });
    console.log(
      JSON.stringify(
        {
          session: r.session,
          vault: r.vault,
          owner: r.owner,
          journal: r.journal,
          binding: r.binding,
          keystorePresent: r.keystorePresent,
          passwordFilePresent: r.passwordFilePresent,
        },
        null,
        2,
      ),
    );
    if (!r.keystorePresent || !r.passwordFilePresent)
      console.error(
        "note: save the session keystore as ~/.foundry/keystores/pm-codex and its password in ~/.proofmeter/secrets/pm-codex.password (0600). This tool never reads them.",
      );
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
