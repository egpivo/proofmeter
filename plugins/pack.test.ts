import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { isolatePluginEnv, pluginDataDir } from "./shared/plugin-env.mjs";

function seedPluginData(home: string, runtime: "claude" | "codex"): string {
  const data = pluginDataDir(home, runtime);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
  mkdirSync(join(home, ".proofmeter", "sessions"), { recursive: true, mode: 0o700 });
  return data;
}

const plugins = dirname(fileURLToPath(import.meta.url));
const repo = dirname(plugins);
const SESSION = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const FORBIDDEN = [/BEGIN (OPENSSH |RSA |EC )?PRIVATE KEY/, /"password"\s*:\s*"[^"]+"/];

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

describe("plugin packaging", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(plugins, "pack.mjs")], { cwd: repo, stdio: "pipe" });
  });

  it("writes the same bundled server into both plugin trees without createRequire", () => {
    const a = readFileSync(join(plugins, "claude-code/server/mcp-server.mjs"), "utf8");
    const b = readFileSync(join(plugins, "codex/server/mcp-server.mjs"), "utf8");
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(10_000);
    expect(a).not.toContain("__pmCreateRequire");
    expect(existsSync(join(plugins, "claude-code/server/launch.mjs"))).toBe(true);
    expect(existsSync(join(plugins, "claude-code/server/plugin-env.mjs"))).toBe(true);
  });

  it("pack is reproducible", () => {
    const h1 = createHash("sha256")
      .update(readFileSync(join(plugins, "claude-code/server/mcp-server.mjs")))
      .digest("hex");
    execFileSync(process.execPath, [join(plugins, "pack.mjs")], { cwd: repo, stdio: "pipe" });
    const h2 = createHash("sha256")
      .update(readFileSync(join(plugins, "claude-code/server/mcp-server.mjs")))
      .digest("hex");
    expect(h2).toBe(h1);
  });

  it("ships identical usage skills", () => {
    const canonical = readFileSync(join(plugins, "shared/skills/proofmeter-usage/SKILL.md"), "utf8");
    expect(readFileSync(join(plugins, "claude-code/skills/proofmeter-usage/SKILL.md"), "utf8")).toBe(
      canonical,
    );
    expect(readFileSync(join(plugins, "codex/skills/proofmeter-usage/SKILL.md"), "utf8")).toBe(canonical);
  });

  it("Claude and Codex manifests match the required layout", () => {
    const claude = JSON.parse(
      readFileSync(join(plugins, "claude-code/.claude-plugin/plugin.json"), "utf8"),
    ) as { name: string; userConfig: { session_address: { required: boolean } } };
    expect(claude.name).toBe("proofmeter-claude");
    const mcp = JSON.parse(readFileSync(join(plugins, "claude-code/.mcp.json"), "utf8")) as {
      mcpServers: { "proofmeter-claude": { args: string[] } };
    };
    expect(JSON.stringify(mcp)).not.toMatch(/ENABLE_LIVE_SIGNING|KEYSTORE|SIGNER|user_config/);
    const cm = JSON.parse(readFileSync(join(plugins, "codex/mcp.json"), "utf8")) as {
      mcpServers: {
        "proofmeter-codex": { type: string; cwd: string; args: string[]; env: Record<string, string> };
      };
    };
    expect(cm.mcpServers["proofmeter-codex"].type).toBe("stdio");
    expect(cm.mcpServers["proofmeter-codex"].args).toEqual(["server/launch.mjs", "codex"]);
    expect(cm.mcpServers["proofmeter-codex"].cwd).toBe("${PLUGIN_ROOT}");
    expect(cm.mcpServers["proofmeter-codex"].env.PROOFMETER_PLUGIN_SESSION_FILE).toBe(
      ["$", "{PLUGIN_DATA}/session.json"].join(""),
    );
    expect(cm.mcpServers["proofmeter-codex"].env.PROOFMETER_PLUGIN_PAYMENT).toBe("1");
    expect(JSON.stringify(cm)).not.toMatch(/env_vars/);
  });

  it("committed plugin files contain no secrets", () => {
    for (const file of walk(plugins)) {
      if (file.endsWith("mcp-server.mjs")) continue;
      const text = readFileSync(file, "utf8");
      for (const re of FORBIDDEN) expect(text, file).not.toMatch(re);
    }
  });

  it("per-run MCP childEnv allowlist is unchanged (live path not the plugin launcher)", () => {
    const src = readFileSync(join(repo, "tests/integration/scripts/child-env.ts"), "utf8");
    expect(src).toMatch(/PROOFMETER_ENABLE_LIVE_SIGNING/);
    expect(src).toMatch(/PROOFMETER_KEYSTORE_PATH/);
    expect(src).toMatch(/export function childEnv/);
  });
});

describe("plugin env isolation", () => {
  it("strips hostile live-signing env and rejects relative journals", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-iso-home-"));
    const pluginRoot = mkdtempSync(join(tmpdir(), "pm-iso-plug-"));
    const outside = mkdtempSync(join(tmpdir(), "pm-iso-out-"));
    const ks = join(outside, "keystore");
    const pw = join(outside, "password");
    writeFileSync(ks, "dummy-keystore");
    writeFileSync(pw, "dummy-password");
    const env: Record<string, string | undefined> = {
      PROOFMETER_ENABLE_LIVE_SIGNING: "44005",
      PROOFMETER_SIGNER: "keystore",
      PROOFMETER_KEYSTORE_PATH: ks,
      PROOFMETER_KEYSTORE_PASSWORD_FILE: pw,
      PROOFMETER_MAX_PAYMENT_RAW: "999999",
      PROOFMETER_MAX_FEE_WEI: "1",
      PROOFMETER_SESSION_ADDRESS: SESSION,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      MCP_DB: "./inside-plugin.sqlite",
    };
    expect(() => isolatePluginEnv(env, { runtime: "claude", home })).toThrow(/does not exist|absolute path/);
    expect(existsSync(join(pluginRoot, "inside-plugin.sqlite"))).toBe(false);
    expect(readFileSync(ks, "utf8")).toBe("dummy-keystore");
    expect(readFileSync(pw, "utf8")).toBe("dummy-password");

    const data = seedPluginData(home, "claude");
    env.MCP_DB = join(data, "mcp-claude.sqlite");
    env.OPS_DB = join(data, "ops-claude.sqlite");
    isolatePluginEnv(env, { runtime: "claude", home });
    expect(env.PROOFMETER_ENABLE_LIVE_SIGNING).toBeUndefined();
    expect(env.PROOFMETER_SIGNER).toBe("readonly");
    expect(env.PROOFMETER_CAPABILITY).toBe("plugin_readonly");
    expect(env.PROOFMETER_KEYSTORE_PATH).toBeUndefined();
    expect(env.PROOFMETER_KEYSTORE_PASSWORD_FILE).toBeUndefined();
    expect(env.PROOFMETER_SESSION_ADDRESS).toBe(SESSION);
    expect(env.MCP_DB.startsWith(realpathSync(data))).toBe(true);
    rmSync(home, { recursive: true, force: true });
    rmSync(pluginRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("reads a secret-free session file when address env is absent", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-sess-home-"));
    const dataRoot = seedPluginData(home, "codex");
    const data = mkdtempSync(join(tmpdir(), "pm-sess-data-"));
    writeFileSync(join(data, "session.json"), JSON.stringify({ runtime: "codex", sessionAddress: SESSION }));
    const env: Record<string, string | undefined> = {
      PROOFMETER_PLUGIN_SESSION_FILE: join(data, "session.json"),
    };
    isolatePluginEnv(env, { runtime: "codex", home });
    expect(env.PROOFMETER_SESSION_ADDRESS).toBe(SESSION);
    expect(env.MCP_DB).toBe(join(realpathSync(dataRoot), "mcp-codex.sqlite"));
    seedPluginData(home, "claude");
    mkdirSync(join(home, ".proofmeter", "live"), { recursive: true });
    writeFileSync(
      join(data, "session-db.json"),
      JSON.stringify({
        runtime: "claude",
        sessionAddress: SESSION,
        mcpDb: join(home, ".proofmeter", "live", "mcp-claude.sqlite"),
      }),
    );
    const env2: Record<string, string | undefined> = {
      PROOFMETER_PLUGIN_SESSION_FILE: join(data, "session-db.json"),
    };
    expect(() => isolatePluginEnv(env2, { runtime: "claude", home })).toThrow(/must stay inside/);
    rmSync(home, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  });

  it("Codex payment mode reads only the expanded Plugin Data session and selects the Codex session keystore", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-codex-payment-home-"));
    const pluginRoot = mkdtempSync(join(tmpdir(), "pm-codex-payment-plugin-"));
    const pluginData = mkdtempSync(join(tmpdir(), "pm-codex-plugin-data-"));
    try {
      const dataRoot = seedPluginData(home, "codex");
      const sessionFile = join(pluginData, "session.json");
      writeFileSync(sessionFile, JSON.stringify({ runtime: "codex", sessionAddress: SESSION }));
      const env: Record<string, string | undefined> = {
        PROOFMETER_PLUGIN_PAYMENT: "1",
        PROOFMETER_PLUGIN_SESSION_FILE: sessionFile,
        PROOFMETER_SIGNER: "readonly",
        PROOFMETER_CAPABILITY: "plugin_readonly",
        PROOFMETER_ENABLE_LIVE_SIGNING: "99999",
        PROOFMETER_KEYSTORE_PATH: "/untrusted/owner-key",
        PROOFMETER_KEYSTORE_PASSWORD_FILE: "/untrusted/owner-password",
      };
      isolatePluginEnv(env, { runtime: "codex", home, pluginRoot });
      expect(env.PROOFMETER_SESSION_ADDRESS).toBe(SESSION);
      expect(env.PLUGIN_ROOT).toBe(pluginRoot);
      expect(env.MCP_DB).toBe(join(realpathSync(dataRoot), "mcp-codex.sqlite"));
      expect(env.PROOFMETER_SIGNER).toBe("keystore");
      expect(env.PROOFMETER_CAPABILITY).toBe("plugin_session");
      expect(env.PROOFMETER_ENABLE_LIVE_SIGNING).toBe("44005");
      expect(env.PROOFMETER_KEYSTORE_PATH).toBe(join(home, ".foundry", "keystores", "pm-codex"));
      expect(env.PROOFMETER_KEYSTORE_PASSWORD_FILE).toBe(
        join(home, ".proofmeter", "secrets", "pm-codex.password"),
      );
      expect(env.PROOFMETER_MAX_PAYMENT_RAW).toBe("10000");
      expect(env.PROOFMETER_PLUGIN_PAYMENT).toBeUndefined();
      expect(env.PROOFMETER_KEYSTORE_PATH).not.toContain("pm-owner");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(pluginRoot, { recursive: true, force: true });
      rmSync(pluginData, { recursive: true, force: true });
    }
  });

  it("Codex payment mode fails closed when Plugin Data is not expanded and never enables Claude", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-codex-payment-fail-"));
    const pluginRoot = mkdtempSync(join(tmpdir(), "pm-codex-payment-plugin-"));
    try {
      seedPluginData(home, "codex");
      seedPluginData(home, "claude");
      expect(() =>
        isolatePluginEnv({ PROOFMETER_PLUGIN_PAYMENT: "1" }, { runtime: "codex", home, pluginRoot }),
      ).toThrow(/requires the expanded.*PLUGIN_DATA/);
      expect(() =>
        isolatePluginEnv({ PROOFMETER_PLUGIN_PAYMENT: "1" }, { runtime: "claude", home, pluginRoot }),
      ).toThrow(/Claude plugin is read-only/);
      expect(() =>
        isolatePluginEnv({ PROOFMETER_PLUGIN_PAYMENT: "true" }, { runtime: "codex", home, pluginRoot }),
      ).toThrow(/must be 0 or 1/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it("does not mkdir ~/.proofmeter and requires Owner-precreated 0700 plugin-data", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-noreal-"));
    const env: Record<string, string | undefined> = { PROOFMETER_SESSION_ADDRESS: SESSION };
    expect(() => isolatePluginEnv(env, { runtime: "codex", home })).toThrow(/mkdir -m 700/);
    expect(existsSync(join(home, ".proofmeter"))).toBe(false);
    const data = seedPluginData(home, "codex");
    chmodSync(data, 0o755);
    expect(() => isolatePluginEnv({ ...env }, { runtime: "codex", home })).toThrow(/0700/);
    chmodSync(data, 0o700);
    isolatePluginEnv(env, { runtime: "codex", home });
    expect(env.PROOFMETER_SIGNER).toBe("readonly");
    expect(env.PROOFMETER_CAPABILITY).toBe("plugin_readonly");
    rmSync(home, { recursive: true, force: true });
  });

  it("rejects symlink, hardlink and path traversal for Codex store paths", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-link-"));
    const data = seedPluginData(home, "codex");
    const live = join(home, ".proofmeter", "live");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "escape.sqlite"), "x");
    expect(() =>
      isolatePluginEnv(
        {
          PROOFMETER_SESSION_ADDRESS: SESSION,
          MCP_DB: join(data, "..", "..", "live", "escape.sqlite"),
        },
        { runtime: "codex", home },
      ),
    ).toThrow(/must stay inside|absolute path/);
    symlinkSync(join(live, "escape.sqlite"), join(data, "mcp-link.sqlite"));
    expect(() =>
      isolatePluginEnv(
        { PROOFMETER_SESSION_ADDRESS: SESSION, MCP_DB: join(data, "mcp-link.sqlite") },
        { runtime: "codex", home },
      ),
    ).toThrow(/symlink/);
    const target = join(live, "hard.sqlite");
    writeFileSync(target, "x");
    const hard = join(data, "mcp-hard.sqlite");
    linkSync(target, hard);
    expect(() =>
      isolatePluginEnv({ PROOFMETER_SESSION_ADDRESS: SESSION, MCP_DB: hard }, { runtime: "codex", home }),
    ).toThrow(/hardlink/);
    rmSync(join(data, "mcp-link.sqlite"));
    writeFileSync(join(live, "escape.sqlite-wal"), "w");
    symlinkSync(join(live, "escape.sqlite-wal"), join(data, "mcp-codex.sqlite-wal"));
    expect(() =>
      isolatePluginEnv(
        { PROOFMETER_SESSION_ADDRESS: SESSION, MCP_DB: join(data, "mcp-codex.sqlite") },
        { runtime: "codex", home },
      ),
    ).toThrow(/symlink/);
    expect(() =>
      isolatePluginEnv(
        {
          PROOFMETER_SESSION_ADDRESS: SESSION,
          PROOFMETER_SESSION_REGISTRY_DIR: data,
        },
        { runtime: "codex", home },
      ),
    ).toThrow(/canonical registry|second registry/);
    const elsewhere = mkdtempSync(join(tmpdir(), "pm-pd-real-"));
    mkdirSync(join(elsewhere, "codex"), { recursive: true, mode: 0o700 });
    chmodSync(join(elsewhere, "codex"), 0o700);
    rmSync(join(home, ".proofmeter", "plugin-data"), { recursive: true, force: true });
    symlinkSync(elsewhere, join(home, ".proofmeter", "plugin-data"));
    expect(() =>
      isolatePluginEnv({ PROOFMETER_SESSION_ADDRESS: SESSION }, { runtime: "codex", home }),
    ).toThrow(/symlink/);
    rmSync(elsewhere, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("launch refuses to start without a session address and does not create journals", () => {
    const home = mkdtempSync(join(tmpdir(), "pm-plugin-home-"));
    try {
      const r = spawnSync(process.execPath, [join(plugins, "claude-code/server/launch.mjs"), "claude"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: home },
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/session file not readable|SESSION_ADDRESS|plugin-data directory/);
      expect(existsSync(join(home, ".proofmeter", "mcp-claude.sqlite"))).toBe(false);
      expect(existsSync(join(home, ".proofmeter"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
