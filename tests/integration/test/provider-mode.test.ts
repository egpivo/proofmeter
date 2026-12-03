/**
 * P1: the Provider's operating mode is explicit and fails closed. A multi-tenant deployment whose registry
 * setting is missing or broken must never start as a single-vault Provider.
 * Spawns the built server (packages/provider-api/dist/server.js); no RPC call is made at startup.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { assertTenantRegistry, ProviderStartupError, resolveProviderMode } from "@proofmeter/provider-api";
import { TenantRegistry } from "@proofmeter/tenant";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SERVER = join(ROOT, "packages/provider-api/dist/server.js");
let dir: string;
let registryPath: string;
let networkJson: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-provider-mode-"));
  registryPath = join(dir, "tenants.sqlite");
  new TenantRegistry(registryPath).close(); // the real schema written by @proofmeter/tenant
  networkJson = join(dir, "network.json");
  writeFileSync(
    networkJson,
    JSON.stringify({
      name: "local",
      chainId: 31337,
      rpcUrl: "http://127.0.0.1:9", // never contacted: nothing calls RPC before the first quote
      token: "0x3333333333333333333333333333333333333333",
      tokenDecimals: 6,
      vault: "0x4444444444444444444444444444444444444444",
      registry: "0x5555555555555555555555555555555555555555",
      deploymentBlock: "0",
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;

/** Starts the server on an OS-assigned port; resolves with its exit code, or "listening" once /health answers. */
async function start(env: Record<string, string>): Promise<{ result: number | "listening"; stderr: string }> {
  const id = seq++;
  const child: ChildProcess = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH ?? "",
      PROOFMETER_NETWORK_JSON: networkJson,
      PROVIDER_DB: join(dir, `p-${id}.sqlite`),
      OPS_DB: join(dir, `o-${id}.sqlite`),
      DISAGREEMENT_DB: join(dir, `d-${id}.sqlite`),
      PORT: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let port: number | undefined;
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  child.stdout?.on("data", (d) => {
    const m = /listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) port = Number(m[1]);
  });
  const exited = new Promise<number>((res) => child.once("exit", (c) => res(c ?? -1)));
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const done = await Promise.race([
        exited,
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 150)),
      ]);
      if (typeof done === "number") return { result: done, stderr };
      if (port === undefined) continue;
      const ok = await fetch(`http://127.0.0.1:${port}/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (ok) return { result: "listening", stderr };
    }
    throw new Error("server neither exited nor listened");
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  }
}

describe("P1 explicit provider mode (spawned server)", () => {
  it("refuses to start without a mode", async () => {
    const r = await start({});
    expect(r.result).not.toBe("listening");
    expect(r.result).not.toBe(0);
    expect(r.stderr).toMatch(/PROOFMETER_PROVIDER_MODE is required/);
  });

  it("refuses an unknown mode", async () => {
    const r = await start({ PROOFMETER_PROVIDER_MODE: "multi" });
    expect(r.result).not.toBe("listening");
    expect(r.stderr).toMatch(/unknown PROOFMETER_PROVIDER_MODE/);
  });

  it("refuses multi-tenant mode without a registry path (no silent single-vault fallback)", async () => {
    const r = await start({ PROOFMETER_PROVIDER_MODE: "multi-tenant" });
    expect(r.result).not.toBe("listening");
    expect(r.stderr).toMatch(/requires PROOFMETER_TENANT_REGISTRY_DB/);
  });

  it("refuses multi-tenant mode with a missing registry file", async () => {
    const r = await start({
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: join(dir, "absent.sqlite"),
    });
    expect(r.result).not.toBe("listening");
    expect(r.stderr).toMatch(/not found/);
  });

  it("starts in multi-tenant mode with a valid registry", async () => {
    const r = await start({
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: registryPath,
    });
    expect(r.result).toBe("listening");
  });

  it("starts the legacy single-vault Provider only when explicitly selected", async () => {
    const r = await start({ PROOFMETER_PROVIDER_MODE: "single-vault" });
    expect(r.result).toBe("listening");
  });

  it("refuses single-vault mode when a registry is also configured (ambiguous)", async () => {
    const r = await start({
      PROOFMETER_PROVIDER_MODE: "single-vault",
      PROOFMETER_TENANT_REGISTRY_DB: registryPath,
    });
    expect(r.result).not.toBe("listening");
  });
});

describe("P1 registry validation", () => {
  it("accepts the real tenant registry schema", () => {
    expect(() => assertTenantRegistry(registryPath)).not.toThrow();
    const m = resolveProviderMode({
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: registryPath,
    });
    expect(m.mode).toBe("multi-tenant");
    expect(m.multiVault).toBeDefined();
  });

  it("refuses a registry missing the expected tables", () => {
    const p = join(dir, "empty.sqlite");
    const db = new DatabaseSync(p);
    db.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE tenants (tenant_id TEXT, owner_address TEXT, disabled_at INTEGER)",
    );
    db.close();
    expect(() => assertTenantRegistry(p)).toThrow(/missing table vaults/);
  });

  it("refuses a registry whose tables lack required columns", () => {
    const p = join(dir, "badcols.sqlite");
    const db = new DatabaseSync(p);
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE tenants (tenant_id TEXT, owner_address TEXT, disabled_at INTEGER);
      CREATE TABLE vaults (vault_address TEXT, tenant_id TEXT, suspended_at INTEGER);
      CREATE TABLE agent_sessions (session_address TEXT, vault_address TEXT)`);
    db.close();
    expect(() => assertTenantRegistry(p)).toThrow(/agent_sessions lacks revoked_at/);
  });

  it("refuses an unreadable registry", () => {
    const p = join(dir, "noread.sqlite");
    new TenantRegistry(p).close();
    chmodSync(p, 0o000);
    try {
      if (process.getuid?.() === 0) return; // root reads anything; the check is meaningless there
      expect(() => assertTenantRegistry(p)).toThrow(ProviderStartupError);
    } finally {
      chmodSync(p, 0o600);
    }
  });

  it("refuses a file that is not a SQLite database", () => {
    const p = join(dir, "garbage.sqlite");
    writeFileSync(p, "not a database");
    expect(() => assertTenantRegistry(p)).toThrow(/not readable/);
  });

  it("refuses a registry in WAL mode", () => {
    const p = join(dir, "wal.sqlite");
    const db = new DatabaseSync(p);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE x (a)");
    try {
      expect(() => assertTenantRegistry(p)).toThrow(/WAL|journal_mode/);
    } finally {
      db.close();
    }
  });
});
