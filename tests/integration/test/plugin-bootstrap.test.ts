/**
 * Codex plugin bootstrap for a NEW session: after the Owner runs bootstrap-session.mjs once, the plugin's
 * own fail-closed checks (isolatePluginEnv, bindSessionDatabase without createIfMissing, PaymentJournal)
 * pass; nothing existing is ever overwritten. Imports plugin SOURCE: no packing.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindSessionDatabase, PaymentJournal } from "@proofmeter/mcp-server";
import { afterEach, describe, expect, it } from "vitest";

// biome-ignore lint/suspicious/noExplicitAny: untyped .mjs plugin source
const bs: any = await import(new URL("../../../plugins/shared/bootstrap-session.mjs", import.meta.url).href);
// biome-ignore lint/suspicious/noExplicitAny: untyped .mjs plugin source
const pe: any = await import(new URL("../../../plugins/shared/plugin-env.mjs", import.meta.url).href);

const SESSION = "0xc05084D4be46bDC6b92A23BaEae3d4699e9B1aF9";
const VAULT = "0x1B4ecd08476f2CD15Fea2686255556C35e47D249";
const OWNER = "0x3dCe28873Fe151475D01522BA242C0859800d8aE";
const V2 = {
  schema: "proofmeter.codex-session/v2",
  sessionAddress: SESSION,
  vaultAddress: VAULT,
  ownerAddress: OWNER,
  chainId: 44005,
  note: "Contains no keys.",
};
const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup(descriptor: Record<string, unknown> = V2) {
  const home = mkdtempSync(join(tmpdir(), "pm-boot-home-"));
  const pluginData = mkdtempSync(join(tmpdir(), "pm-boot-data-"));
  const pluginRoot = mkdtempSync(join(tmpdir(), "pm-boot-root-"));
  cleanup.push(home, pluginData, pluginRoot);
  const file = join(home, "downloaded-session.json");
  writeFileSync(file, JSON.stringify(descriptor));
  return { home, pluginData, pluginRoot, file, install: join(pluginData, "session.json") };
}

describe("Codex plugin session bootstrap", () => {
  it("a fresh machine: bootstrap once, then the plugin's fail-closed startup checks pass", () => {
    const s = setup();
    const r = bs.bootstrapCodexSession({ descriptor: s.file, install: s.install, home: s.home });
    expect(r).toMatchObject({ session: SESSION, vault: VAULT, owner: OWNER, keystorePresent: false });
    const data = pe.pluginDataDir(s.home, "codex");
    expect(statSync(data).mode & 0o777).toBe(0o700);
    expect(statSync(join(s.home, ".proofmeter", "sessions")).mode & 0o777).toBe(0o700);
    expect(statSync(r.journal).mode & 0o777).toBe(0o600);
    expect(statSync(r.binding).mode & 0o777).toBe(0o600);
    // the plugin environment resolves the tenant vault from the installed descriptor
    const env: Record<string, string | undefined> = {
      PROOFMETER_PLUGIN_PAYMENT: "1",
      PROOFMETER_PLUGIN_SESSION_FILE: s.install,
    };
    pe.isolatePluginEnv(env, { runtime: "codex", home: s.home, pluginRoot: s.pluginRoot });
    expect(env.PROOFMETER_TENANT_VAULT).toBe(VAULT);
    expect(env.MCP_DB).toBe(r.journal); // canonical (realpath) journal
    // the MCP server's own binding check (plugin mode never creates one) now passes
    expect(
      bindSessionDatabase(env.PROOFMETER_SESSION_REGISTRY_DIR as string, SESSION, env.MCP_DB as string, {
        createIfMissing: false,
      }),
    ).toBe(r.journal);
    // and the empty journal initializes as a valid payment journal
    const db = new DatabaseSync(r.journal);
    expect(() => new PaymentJournal(db)).not.toThrow();
    db.close();
  });

  it("is idempotent and never overwrites an existing journal, binding or descriptor", () => {
    const s = setup();
    const r = bs.bootstrapCodexSession({ descriptor: s.file, install: s.install, home: s.home });
    const db = new DatabaseSync(r.journal);
    new PaymentJournal(db);
    db.close();
    const before = readFileSync(r.journal);
    const again = bs.bootstrapCodexSession({ descriptor: s.file, install: s.install, home: s.home });
    expect(again.actions.join("\n")).toMatch(/keep existing journal/);
    expect(again.actions.join("\n")).toMatch(/keep existing binding/);
    expect(readFileSync(r.journal).equals(before)).toBe(true);
    // a different descriptor at the install path is refused, not replaced
    writeFileSync(s.file, JSON.stringify({ ...V2, note: "changed" }));
    expect(() => bs.bootstrapCodexSession({ descriptor: s.file, install: s.install, home: s.home })).toThrow(
      /refusing to overwrite/,
    );
  });

  it("refuses to rebind a session already bound to another journal", () => {
    const s = setup();
    const reg = join(s.home, ".proofmeter", "sessions");
    mkdirSync(reg, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(reg, `${SESSION.toLowerCase()}.json`),
      JSON.stringify({ session: SESSION.toLowerCase(), journal: "/elsewhere/mcp.sqlite" }),
    );
    expect(() => bs.bootstrapCodexSession({ descriptor: s.file, home: s.home })).toThrow(/already bound/);
  });

  it("refuses descriptors that are not v2 public-address-only Aevum descriptors", () => {
    for (const bad of [
      { ...V2, chainId: 1 },
      (({ schema: _s, ...rest }) => rest)(V2), // missing schema
      (({ chainId: _c, ...rest }) => rest)(V2), // missing chainId
      { ...V2, schema: "proofmeter.codex-session/v9" },
      { ...V2, privateKey: "0x00" },
      { sessionAddress: SESSION }, // v1: no tenant vault
      { ...V2, vaultAddress: SESSION },
    ]) {
      const s = setup(bad);
      expect(
        () => bs.bootstrapCodexSession({ descriptor: s.file, home: s.home }),
        JSON.stringify(bad),
      ).toThrow();
    }
  });

  it("refuses an existing sessions registry that is group/world writable", () => {
    const s = setup();
    const reg = join(s.home, ".proofmeter", "sessions");
    mkdirSync(reg, { recursive: true });
    chmodSync(reg, 0o777);
    expect(() => bs.bootstrapCodexSession({ descriptor: s.file, home: s.home })).toThrow(
      /group\/world writable/,
    );
  });

  it("refuses an existing plugin-data directory that is not 0700; dry-run writes nothing", () => {
    const s = setup();
    const dry = bs.bootstrapCodexSession({
      descriptor: s.file,
      install: s.install,
      home: s.home,
      dryRun: true,
    });
    expect(dry.actions.length).toBeGreaterThan(0);
    expect(() => statSync(join(s.home, ".proofmeter"))).toThrow();
    const data = pe.pluginDataDir(s.home, "codex");
    mkdirSync(data, { recursive: true });
    chmodSync(data, 0o755);
    expect(() => bs.bootstrapCodexSession({ descriptor: s.file, home: s.home })).toThrow(/0700/);
  });
});
