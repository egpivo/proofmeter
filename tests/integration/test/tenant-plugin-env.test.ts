/**
 * M4 — Codex per-user session descriptor (vaultAddress + ownerAddress) in the plugin environment.
 * Imports the plugin SOURCE (plugins/shared/plugin-env.mjs) directly: no packing, no bundle regeneration.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// biome-ignore lint/suspicious/noExplicitAny: untyped .mjs plugin source
const pe: any = await import(new URL("../../../plugins/shared/plugin-env.mjs", import.meta.url).href);
const SESSION = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const VAULT = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

function codexEnv(descriptor: Record<string, unknown>, extra: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "pm-tenant-home-"));
  const pluginRoot = mkdtempSync(join(tmpdir(), "pm-tenant-plugin-"));
  const pluginData = mkdtempSync(join(tmpdir(), "pm-tenant-data-"));
  cleanup.push(home, pluginRoot, pluginData);
  const data = pe.pluginDataDir(home, "codex");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
  mkdirSync(join(home, ".proofmeter", "sessions"), { recursive: true, mode: 0o700 });
  const sessionFile = join(pluginData, "session.json");
  writeFileSync(sessionFile, JSON.stringify(descriptor));
  const env: Record<string, string | undefined> = {
    PROOFMETER_PLUGIN_PAYMENT: "1",
    PROOFMETER_PLUGIN_SESSION_FILE: sessionFile,
    ...extra,
  };
  return { env, run: () => pe.isolatePluginEnv(env, { runtime: "codex", home, pluginRoot }), home };
}

describe("M4 Codex descriptor: vault and Owner from session.json only", () => {
  it("v2 descriptor (as served by /api/codex-descriptor) exports the tenant vault and Owner", () => {
    const { env, run, home } = codexEnv({
      schema: "proofmeter.codex-session/v2",
      runtime: "codex",
      sessionAddress: SESSION,
      vaultAddress: VAULT,
      ownerAddress: OWNER,
      chainId: 44005,
      note: "no keys",
    });
    run();
    expect(env.PROOFMETER_SESSION_ADDRESS).toBe(SESSION);
    expect(env.PROOFMETER_TENANT_VAULT).toBe(VAULT);
    expect(env.PROOFMETER_TENANT_OWNER).toBe(OWNER);
    // unchanged plugin restrictions: local session keystore, plugin_session capability, live chain only
    expect(env.PROOFMETER_SIGNER).toBe("keystore");
    expect(env.PROOFMETER_CAPABILITY).toBe("plugin_session");
    expect(env.PROOFMETER_KEYSTORE_PATH).toBe(join(home, ".foundry", "keystores", "pm-codex"));
    expect(env.PROOFMETER_MAX_PAYMENT_RAW).toBe("10000");
  });
  it("legacy descriptor (no vault/Owner) keeps today's behaviour: no tenant variables", () => {
    const { env, run } = codexEnv({ runtime: "codex", sessionAddress: SESSION });
    run();
    expect(env.PROOFMETER_TENANT_VAULT).toBeUndefined();
    expect(env.PROOFMETER_TENANT_OWNER).toBeUndefined();
  });
  it("tenant variables from the outside environment are stripped (only session.json may set them)", () => {
    const { env, run } = codexEnv(
      { runtime: "codex", sessionAddress: SESSION },
      { PROOFMETER_TENANT_VAULT: VAULT, PROOFMETER_TENANT_OWNER: OWNER },
    );
    run();
    expect(env.PROOFMETER_TENANT_VAULT).toBeUndefined();
    expect(env.PROOFMETER_TENANT_OWNER).toBeUndefined();
    const v2 = codexEnv(
      {
        schema: "proofmeter.codex-session/v2",
        runtime: "codex",
        sessionAddress: SESSION,
        vaultAddress: VAULT,
        ownerAddress: OWNER,
        chainId: 44005,
      },
      { PROOFMETER_TENANT_VAULT: "0x3333333333333333333333333333333333333333" },
    );
    v2.run();
    expect(v2.env.PROOFMETER_TENANT_VAULT).toBe(VAULT);
  });
  it.each([
    [{ vaultAddress: VAULT }, /both vaultAddress and ownerAddress/],
    [{ ownerAddress: OWNER }, /both vaultAddress and ownerAddress/],
    [{ vaultAddress: "0x12", ownerAddress: OWNER }, /public 0x addresses/],
    [{ vaultAddress: VAULT, ownerAddress: VAULT }, /must all differ/],
    [{ vaultAddress: SESSION, ownerAddress: OWNER }, /must all differ/],
    [{ vaultAddress: VAULT, ownerAddress: SESSION }, /must all differ/],
    [{ vaultAddress: VAULT, ownerAddress: OWNER, ownerPrivateKey: "0xabc" }, /secret fields/],
    [{ vaultAddress: VAULT, ownerAddress: OWNER, chainId: 44005 }, /schema/],
    [{ vaultAddress: VAULT, ownerAddress: OWNER, schema: "proofmeter.codex-session/v2" }, /chainId 44005/],
    [
      { vaultAddress: VAULT, ownerAddress: OWNER, schema: "proofmeter.codex-session/v2", chainId: 1 },
      /chainId 44005/,
    ],
    [
      { vaultAddress: VAULT, ownerAddress: OWNER, schema: "proofmeter.codex-session/v1", chainId: 44005 },
      /schema/,
    ],
  ])("invalid descriptor %j is refused", (extra, err) => {
    const { run } = codexEnv({ runtime: "codex", sessionAddress: SESSION, ...extra });
    expect(run).toThrow(err);
  });
});

describe("demo signature fuse: maxSignaturesPerProcess from session.json only", () => {
  it("an Owner-set maxSignaturesPerProcess is exported to the MCP process", () => {
    const { env, run } = codexEnv({ runtime: "codex", sessionAddress: SESSION, maxSignaturesPerProcess: 1 });
    run();
    expect(env.PROOFMETER_MAX_SIGNATURES_PER_PROCESS).toBe("1");
  });
  it("absent: no fuse; an inherited environment value is stripped", () => {
    const { env, run } = codexEnv(
      { runtime: "codex", sessionAddress: SESSION },
      { PROOFMETER_MAX_SIGNATURES_PER_PROCESS: "1000" },
    );
    run();
    expect(env.PROOFMETER_MAX_SIGNATURES_PER_PROCESS).toBeUndefined();
  });
  it.each([0, -1, 1.5, "1", 1001, null])("invalid maxSignaturesPerProcess %j is refused", (v) => {
    const { run } = codexEnv({ runtime: "codex", sessionAddress: SESSION, maxSignaturesPerProcess: v });
    expect(run).toThrow(/maxSignaturesPerProcess/);
  });
});

describe("hosted Provider: providerUrl from session.json only", () => {
  const HOSTED = "https://provider.example.test";
  it("absent: PROOFMETER_PROVIDER_URL stays unset, so the MCP server keeps its localhost default", () => {
    const { env, run } = codexEnv({ runtime: "codex", sessionAddress: SESSION });
    run();
    expect(env.PROOFMETER_PROVIDER_URL).toBeUndefined();
  });
  it.each([HOSTED, `${HOSTED}/`, "https://provider.example.test:8443"])(
    "valid https origin %s is selected",
    (u) => {
      const { env, run } = codexEnv({ runtime: "codex", sessionAddress: SESSION, providerUrl: u });
      run();
      expect(env.PROOFMETER_PROVIDER_URL).toBe(new URL(u).origin);
    },
  );
  it("an inherited environment value cannot override session.json", () => {
    const { env, run } = codexEnv(
      { runtime: "codex", sessionAddress: SESSION, providerUrl: HOSTED },
      { PROOFMETER_PROVIDER_URL: "https://attacker.example.test" },
    );
    run();
    expect(env.PROOFMETER_PROVIDER_URL).toBe(HOSTED);
  });
  it.each([
    ["http", "http://provider.example.test"],
    ["credentials", "https://user:pw@provider.example.test"],
    ["username only", "https://user@provider.example.test"],
    ["query", "https://provider.example.test/?x=1"],
    ["empty query", "https://provider.example.test/?"],
    ["fragment", "https://provider.example.test/#f"],
    ["path", "https://provider.example.test/v1"],
    ["other scheme", "file:///etc/passwd"],
    ["not a URL", "provider.example.test"],
    ["whitespace", " https://provider.example.test"],
    ["empty", ""],
    ["non-string", 42],
  ])("rejects %s", (_name, u) => {
    const { run } = codexEnv({ runtime: "codex", sessionAddress: SESSION, providerUrl: u });
    expect(run).toThrow(/providerUrl must be an https:\/\/ origin/);
  });
  it("the error never echoes the URL", () => {
    const { run } = codexEnv({
      runtime: "codex",
      sessionAddress: SESSION,
      providerUrl: "http://secret-host.example.test",
    });
    expect(run).toThrow(expect.objectContaining({ message: expect.not.stringContaining("secret-host") }));
  });
});
