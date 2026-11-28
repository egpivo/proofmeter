import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AuditStore, PaymentJournal } from "@proofmeter/mcp-server";
import { AUDIT_SCHEMA_VERSION, type AuditRecord } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const MCP_DIST = resolve(ROOT, "packages/mcp-server/dist/main.js");
const PLUGIN_LAUNCH = join(ROOT, "plugins/claude-code/server/launch.mjs");

let anvil: Anvil;
let fx: Fixture;
let dir: string;

beforeAll(async () => {
  execFileSync(process.execPath, [join(ROOT, "plugins/pack.mjs")], { cwd: ROOT, stdio: "pipe" });
  execFileSync("pnpm", ["--filter", "@proofmeter/mcp-server", "build"], { cwd: ROOT, stdio: "pipe" });
  dir = mkdtempSync(join(tmpdir(), "pm-n1-"));
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl);
  writeFileSync(
    join(dir, "network.json"),
    JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }),
  );
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function pluginHome(): string {
  const home = mkdtempSync(join(tmpdir(), "pm-n1-home-"));
  const data = join(home, ".proofmeter", "plugin-data", "claude");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
  mkdirSync(join(home, ".proofmeter", "sessions"), { recursive: true, mode: 0o700 });
  return home;
}

function writeBinding(home: string, session: string, mcpDb: string) {
  const registry = join(home, ".proofmeter", "sessions");
  const journal = join(realpathSync(dirname(mcpDb)), basename(mcpDb));
  writeFileSync(
    join(registry, `${session.toLowerCase()}.json`),
    `${JSON.stringify({ session: session.toLowerCase(), journal })}\n`,
    { mode: 0o600 },
  );
}

function seedJournal(mcpDb: string, session: string) {
  mkdirSync(dirname(mcpDb), { recursive: true });
  const audits = new AuditStore(mcpDb);
  const journal = new PaymentJournal(audits.db);
  const requestId = `0x${"11".repeat(32)}`;
  journal.insertQuoted({
    requestId,
    session,
    runtime: "claude",
    resource: "/v1/market-data/ETH",
    providerUrl: "http://127.0.0.1:8402",
    chainId: 31337,
    vault: fx.cfg.vault,
    serviceId: fx.serviceId,
    serviceVersion: 1,
    amountRaw: "100",
    payee: fx.cfg.vault,
  });
  return { audits, journal, requestId };
}

function fileHash(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function dumpDb(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((t) => t.name);
    const rows: Record<string, unknown> = {};
    for (const name of tables) {
      if (name.startsWith("sqlite_")) continue;
      rows[name] = db.prepare(`SELECT * FROM "${name}"`).all();
    }
    return { schema, rows };
  } finally {
    db.close();
  }
}

function sidecarState(path: string) {
  return {
    db: fileHash(path),
    wal: fileHash(`${path}-wal`),
    shm: fileHash(`${path}-shm`),
    dump: dumpDb(path),
  };
}

async function pluginClient(home: string, mcpDb: string) {
  const data = join(home, ".proofmeter", "plugin-data", "claude");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PLUGIN_LAUNCH, "claude"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
      PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      PROOFMETER_SESSION_REGISTRY_DIR: join(home, ".proofmeter", "sessions"),
      MCP_DB: mcpDb,
      OPS_DB: join(data, "ops-claude.sqlite"),
      PROOFMETER_DISAGREEMENT_DB: join(data, "disagreements-claude.sqlite"),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "n1-plugin", version: "0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: r.isError === true, body: JSON.parse(r.content[0]?.text ?? "null") };
  };
  return { client, tools, call };
}

async function ownerLiveClient(home: string, mcpDb: string, providerUrl?: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_DIST],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      PROOFMETER_CAPABILITY: "owner_live",
      PROOFMETER_RUNTIME: "claude",
      PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
      PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      PROOFMETER_SIGNER: "anvil-unlocked",
      PROOFMETER_PROVIDER_URL: providerUrl ?? "http://127.0.0.1:9",
      PROOFMETER_SESSION_REGISTRY_DIR: join(home, ".proofmeter", "sessions"),
      MCP_DB: mcpDb,
      OPS_DB: join(home, "ops-owner.sqlite"),
      PROOFMETER_DISAGREEMENT_DB: join(home, "disagreements-owner.sqlite"),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "n1-owner", version: "0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: r.isError === true, body: JSON.parse(r.content[0]?.text ?? "null") };
  };
  return { client, tools, call };
}

function leaseRow(mcpDb: string, session: string) {
  const db = new DatabaseSync(mcpDb, { readOnly: true });
  try {
    return db
      .prepare("SELECT owner, pid, acquired_at_ms, expires_at_ms FROM session_leases WHERE session = ?")
      .get(session.toLowerCase()) as
      | { owner: string; pid: number; acquired_at_ms: number; expires_at_ms: number }
      | undefined;
  } finally {
    db.close();
  }
}

describe("N1 plugin_readonly lifecycle", () => {
  it("starts without reconciling, leasing, migrating, or creating payments", async () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    const seeded = seedJournal(mcpDb, fx.accounts.claude.address);
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    const before = sidecarState(mcpDb);
    const { client, tools, call } = await pluginClient(home, mcpDb);
    try {
      expect(tools).toEqual(["get_budget", "get_receipts", "list_services"]);
      const budget = await call("get_budget");
      expect(budget.isError).toBe(false);
      expect(budget.body.session).toMatchObject({ address: fx.accounts.claude.address });
    } finally {
      await client.close();
    }
    const after = sidecarState(mcpDb);
    expect(after.dump.schema).toEqual(before.dump.schema);
    expect(after.dump.rows.payment_journal).toEqual(before.dump.rows.payment_journal);
    expect(after.dump.rows.payment_attempts).toEqual(before.dump.rows.payment_attempts);
    expect(after.dump.rows.payment_journal_transitions).toEqual(before.dump.rows.payment_journal_transitions);
    expect(after.dump.rows.session_leases).toEqual(before.dump.rows.session_leases);
    expect(seeded.journal.acquireLease(fx.accounts.claude.address, "owner-fixture", 60_000)).toBe(true);
    seeded.audits.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("does not expose pay_and_call or recover_payment", async () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    seedJournal(mcpDb, fx.accounts.claude.address).audits.close();
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    const { client, tools, call } = await pluginClient(home, mcpDb);
    try {
      expect(tools).toContain("list_services");
      expect(tools).toContain("get_budget");
      expect(tools).toContain("get_receipts");
      expect(tools).not.toContain("pay_and_call");
      expect(tools).not.toContain("recover_payment");
      await expect(call("pay_and_call", { resource: "/v1/market-data/ETH" })).rejects.toThrow();
      await expect(
        call("recover_payment", { requestId: `0x${"ab".repeat(32)}`, txHash: `0x${"cd".repeat(32)}` }),
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("does not mutate a WAL journal including outstanding WAL pages", async () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    const seeded = seedJournal(mcpDb, fx.accounts.claude.address);
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    expect(existsSync(`${mcpDb}-wal`)).toBe(true);
    const before = sidecarState(mcpDb);
    const { client, call } = await pluginClient(home, mcpDb);
    try {
      expect((await call("get_budget")).isError).toBe(false);
      expect((await call("list_services")).isError).toBe(false);
      const receipts = await call("get_receipts");
      expect(receipts.isError).toBe(false);
      expect(receipts.body.count).toBe(0);
    } finally {
      await client.close();
    }
    const after = sidecarState(mcpDb);
    expect(after.db).toBe(before.db);
    expect(after.wal).toBe(before.wal);
    expect(after.dump).toEqual(before.dump);
    seeded.audits.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("runs concurrently with Owner Live MCP without stealing the lease", async () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    seedJournal(mcpDb, fx.accounts.claude.address).audits.close();
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    const hang = createServer((_req, _res) => {
      /* keep the Owner pay_and_call lease held */
    });
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const providerUrl = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
    const live = await ownerLiveClient(home, mcpDb, providerUrl);
    try {
      expect(live.tools).toContain("pay_and_call");
      expect(live.tools).toContain("recover_payment");
      const pendingPay = live.call("pay_and_call", { resource: "/v1/other" });
      let leaseBefore: ReturnType<typeof leaseRow>;
      for (let i = 0; i < 50; i++) {
        leaseBefore = leaseRow(mcpDb, fx.accounts.claude.address);
        if (leaseBefore) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(leaseBefore).toBeTruthy();
      const dumpBefore = dumpDb(mcpDb);
      const plugin = await pluginClient(home, mcpDb);
      try {
        expect((await plugin.call("get_budget")).isError).toBe(false);
        expect((await plugin.call("list_services")).isError).toBe(false);
        expect((await plugin.call("get_receipts")).isError).toBe(false);
      } finally {
        await plugin.client.close();
      }
      const leaseAfter = leaseRow(mcpDb, fx.accounts.claude.address);
      expect(leaseAfter?.owner).toBe(leaseBefore?.owner);
      expect(leaseAfter?.pid).toBe(leaseBefore?.pid);
      expect(leaseAfter?.acquired_at_ms).toBe(leaseBefore?.acquired_at_ms);
      const dumpAfter = dumpDb(mcpDb);
      expect(dumpAfter.rows.payment_journal).toEqual(dumpBefore.rows.payment_journal);
      expect(dumpAfter.rows.payment_attempts).toEqual(dumpBefore.rows.payment_attempts);
      expect(dumpAfter.rows.payment_journal_transitions).toEqual(dumpBefore.rows.payment_journal_transitions);
      await live.client.close();
      await pendingPay.catch(() => undefined);
    } finally {
      await new Promise<void>((r) => hang.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fails closed on unknown PROOFMETER_CAPABILITY", () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    seedJournal(mcpDb, fx.accounts.claude.address).audits.close();
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    const r = spawnSync(process.execPath, [MCP_DIST], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PROOFMETER_CAPABILITY: "readonly",
        PROOFMETER_RUNTIME: "claude",
        PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
        PROOFMETER_SIGNER: "readonly",
        PROOFMETER_SESSION_REGISTRY_DIR: join(home, ".proofmeter", "sessions"),
        MCP_DB: mcpDb,
      },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unknown PROOFMETER_CAPABILITY/);
    rmSync(home, { recursive: true, force: true });
  });

  it("rejects readonly signer without plugin_readonly before creating journals", () => {
    const scratch = mkdtempSync(join(tmpdir(), "pm-m1-noside-"));
    const mcpDb = join(scratch, "nested", "mcp.sqlite");
    const addr = fx.accounts.claude.address;
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: scratch,
      PROOFMETER_RUNTIME: "claude",
      PROOFMETER_SESSION_ADDRESS: addr,
      PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      PROOFMETER_SIGNER: "readonly",
      MCP_DB: mcpDb,
    };
    const missing = spawnSync(process.execPath, [MCP_DIST], { encoding: "utf8", env });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toMatch(
      /PROOFMETER_SIGNER=readonly requires PROOFMETER_CAPABILITY=plugin_readonly \(got unset\)/,
    );
    const ownerLive = spawnSync(process.execPath, [MCP_DIST], {
      encoding: "utf8",
      env: { ...env, PROOFMETER_CAPABILITY: "owner_live" },
    });
    expect(ownerLive.status).not.toBe(0);
    expect(ownerLive.stderr).toMatch(/got owner_live/);
    expect(existsSync(join(scratch, "nested"))).toBe(false);
    expect(existsSync(mcpDb)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("reads committed audits that remain only in an uncheckpointed WAL", async () => {
    const home = pluginHome();
    const mcpDb = join(home, ".proofmeter", "plugin-data", "claude", "mcp-claude.sqlite");
    const seeded = seedJournal(mcpDb, fx.accounts.claude.address);
    writeBinding(home, fx.accounts.claude.address, mcpDb);
    // Baseline: move schema/seed rows into the main file, then freeze checkpointing.
    seeded.audits.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;");
    const requestId = `0x${"ab".repeat(32)}`;
    seeded.audits.put(sampleAudit(fx.accounts.claude.address, requestId));
    const walPath = `${mcpDb}-wal`;
    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(32);
    const walMagic = readFileSync(walPath).readUInt32BE(0);
    expect([0x377f0682, 0x377f0683]).toContain(walMagic);
    const beforeNoop = walNoop(seeded.audits.db);
    expect(beforeNoop.log).toBeGreaterThan(beforeNoop.checkpointed);
    const copy = join(home, "main-file-only.sqlite");
    copyFileSync(mcpDb, copy);
    const copyDb = new DatabaseSync(copy, { readOnly: true });
    try {
      const copied = copyDb
        .prepare("SELECT 1 AS ok FROM audits WHERE request_id = ?")
        .get(requestId.toLowerCase());
      expect(copied).toBeUndefined();
    } finally {
      copyDb.close();
    }
    const walBefore = fileHash(walPath);
    const dbBefore = fileHash(mcpDb);
    const shmBefore = fileHash(`${mcpDb}-shm`);
    const { client, call } = await pluginClient(home, mcpDb);
    try {
      const receipts = await call("get_receipts");
      expect(receipts.isError).toBe(false);
      const body = receipts.body as { count: number; receipts: Array<{ audit: { requestId: string } }> };
      expect(body.receipts.some((r) => r.audit.requestId.toLowerCase() === requestId)).toBe(true);
    } finally {
      await client.close();
    }
    const afterNoop = walNoop(seeded.audits.db);
    expect(afterNoop.log).toBeGreaterThan(afterNoop.checkpointed);
    expect(afterNoop.log).toBe(beforeNoop.log);
    expect(afterNoop.checkpointed).toBe(beforeNoop.checkpointed);
    expect(fileHash(walPath)).toBe(walBefore);
    expect(fileHash(mcpDb)).toBe(dbBefore);
    expect(seeded.journal.holdsLease(fx.accounts.claude.address, "plugin")).toBe(false);
    const shmAfter = fileHash(`${mcpDb}-shm`);
    // SHM holds WAL locks; a reader may attach without checkpointing. Application tables must not change.
    if (shmBefore !== shmAfter) {
      expect(fileHash(mcpDb)).toBe(dbBefore);
      expect(fileHash(walPath)).toBe(walBefore);
    }
    seeded.audits.close();
    rmSync(home, { recursive: true, force: true });
  });
});

function walNoop(db: DatabaseSync): { busy: number; log: number; checkpointed: number } {
  return db.prepare("PRAGMA wal_checkpoint(NOOP)").get() as {
    busy: number;
    log: number;
    checkpointed: number;
  };
}

function sampleAudit(session: string, requestId: string): AuditRecord {
  const z = `0x${"00".repeat(20)}`;
  return {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    network: { name: "anvil", chainId: 31337 },
    vault: fx.cfg.vault,
    token: fx.cfg.token,
    transactionHash: `0x${"cd".repeat(32)}`,
    blockNumber: "1",
    owner: z,
    session,
    serviceId: fx.serviceId,
    requestId,
    payee: fx.cfg.vault,
    amountRaw: "100",
    serviceVersion: 1,
    appliedTier: 0,
    dataWatermark: `0x${"ee".repeat(32)}`,
    sessionGeneration: "1",
    timestamp: "1",
    matchingTokenTransfer: {
      token: fx.cfg.token,
      from: fx.cfg.vault,
      to: fx.cfg.vault,
      valueRaw: "100",
      logIndex: 0,
    },
    verificationChecks: [],
    deliveryMetadata: {
      recordedBy: "test",
      resource: "/v1/market-data/ETH",
      quoteIssuedAt: "1",
      deliveredAt: "1",
      contentSha256: "aa".repeat(32),
      contentType: "application/json",
    },
    evidence: { onchainProves: [], offchainRecorded: [], unverified: [] },
    limitations: [],
  };
}
