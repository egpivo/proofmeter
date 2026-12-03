import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildProviderApp } from "@proofmeter/provider-api";
import { PAYMENT_HEADERS } from "@proofmeter/shared";
import { TelemetryStore } from "@proofmeter/shared/node";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import { createPublicClient, http } from "viem";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHILD_ENV_ALLOWLIST } from "../scripts/child-env.ts";

const ANVIL_CLAUDE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ANVIL_CODEX = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

let anvil: Anvil;
let aevumAnvil: Anvil;
let fx: Fixture;
let dir: string;

beforeAll(async () => {
  execFileSync(process.execPath, [join(ROOT, "plugins/pack.mjs")], { cwd: ROOT, stdio: "pipe" });
  dir = mkdtempSync(join(tmpdir(), "pm-plugin-stdio-"));
  anvil = await startAnvil();
  aevumAnvil = await startAnvil({ chainId: 44005 });
  fx = await deployFixture(anvil.rpcUrl);
  writeFileSync(
    join(dir, "network.json"),
    JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }),
  );
  writeFileSync(
    join(dir, "aevum-shaped.json"),
    JSON.stringify({
      name: "fixture-aevum-id",
      chainId: 44005,
      rpcUrl: aevumAnvil.rpcUrl,
      vault: fx.cfg.vault,
      registry: fx.cfg.registry,
      token: fx.cfg.token,
      tokenDecimals: fx.cfg.tokenDecimals,
      deploymentBlock: "1",
    }),
  );
});

afterAll(async () => {
  await anvil?.stop();
  await aevumAnvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function pluginData(home: string, runtime: "claude" | "codex"): string {
  const data = join(home, ".proofmeter", "plugin-data", runtime);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
  return data;
}

function writeBinding(registryDir: string, session: string, mcpDb: string) {
  mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  const journal = join(realpathSync(dirname(mcpDb)), basename(mcpDb));
  writeFileSync(
    join(registryDir, `${session.toLowerCase()}.json`),
    `${JSON.stringify({ session: session.toLowerCase(), journal })}\n`,
    { mode: 0o600 },
  );
}

async function withClient(
  runtime: "claude" | "codex",
  extra: Record<string, string>,
  fn: (
    call: (
      name: string,
      args?: Record<string, unknown>,
    ) => Promise<{ isError: boolean; body: Record<string, unknown> }>,
    tools: string[],
  ) => Promise<void>,
) {
  const home = extra.HOME ?? dir;
  const data = pluginData(home, runtime);
  const mcpDb = extra.MCP_DB ?? join(data, `mcp-${runtime}.sqlite`);
  const opsDb = extra.OPS_DB ?? join(data, `ops-${runtime}.sqlite`);
  const ledger = extra.PROOFMETER_DISAGREEMENT_DB ?? join(data, `disagreements-${runtime}.sqlite`);
  const registry = join(home, ".proofmeter", "sessions");
  if (!existsSync(registry)) mkdirSync(registry, { recursive: true, mode: 0o700 });
  const session = extra.PROOFMETER_SESSION_ADDRESS;
  if (session) writeBinding(registry, session, mcpDb);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      join(ROOT, "plugins", runtime === "claude" ? "claude-code" : "codex", "server/launch.mjs"),
      runtime,
    ],
    cwd: join(ROOT, "plugins", runtime === "claude" ? "claude-code" : "codex"),
    env: {
      PATH: process.env.PATH ?? "",
      ...extra,
      HOME: extra.HOME ?? home,
      PROOFMETER_SESSION_REGISTRY_DIR: registry,
      MCP_DB: mcpDb,
      OPS_DB: opsDb,
      PROOFMETER_DISAGREEMENT_DB: ledger,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  const client = new Client({ name: "plugin-pack", version: "0" });
  try {
    await client.connect(transport);
  } catch (e) {
    // surface the server's own startup refusal (it exits before the MCP handshake)
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nserver stderr: ${stderr}`);
  }
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      return {
        isError: r.isError === true,
        body: JSON.parse(r.content[0]?.text ?? "null") as Record<string, unknown>,
      };
    };
    await fn(call, tools);
  } finally {
    await client.close();
  }
}

describe("packaged plugin stdio MCP", () => {
  it("Claude and Codex bundles each return get_budget for their own session journal", async () => {
    await withClient(
      "claude",
      {
        PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      },
      async (call, tools) => {
        expect(tools).toEqual(["get_budget", "get_receipts", "list_services"]);
        expect(tools).not.toContain("pay_and_call");
        expect(tools).not.toContain("recover_payment");
        const r = await call("get_budget");
        expect(r.isError).toBe(false);
        expect(r.body.session).toMatchObject({ address: fx.accounts.claude.address });
      },
    );
    await withClient(
      "codex",
      {
        PROOFMETER_SESSION_ADDRESS: fx.accounts.codex.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      },
      async (call) => {
        const r = await call("get_budget");
        expect(r.isError).toBe(false);
        expect(r.body.session).toMatchObject({ address: fx.accounts.codex.address });
      },
    );
  });

  it("hostile parent live-signing env cannot enable plugin signing or touch dummy keystores", async () => {
    const home = mkdtempSync(join(tmpdir(), "pm-hostile-home-"));
    const pluginRoot = mkdtempSync(join(tmpdir(), "pm-plug-root-"));
    const outside = mkdtempSync(join(tmpdir(), "pm-ks-out-"));
    const ks = join(outside, "keystore");
    const pw = join(outside, "password");
    writeFileSync(ks, "FIXTURE_NOT_A_KEYSTORE");
    writeFileSync(pw, "FIXTURE_NOT_A_PASSWORD");
    await withClient(
      "claude",
      {
        HOME: home,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        PLUGIN_ROOT: pluginRoot,
        PROOFMETER_ENABLE_LIVE_SIGNING: "44005",
        PROOFMETER_SIGNER: "keystore",
        PROOFMETER_KEYSTORE_PATH: ks,
        PROOFMETER_KEYSTORE_PASSWORD_FILE: pw,
        PROOFMETER_MAX_PAYMENT_RAW: "999999",
        PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      },
      async (call) => {
        const budget = await call("get_budget");
        expect(budget.isError).toBe(false);
        const listed = (await call("list_services")).body;
        expect(listed).toBeDefined();
        await expect(call("pay_and_call", { resource: "/v1/market-data/ETH" })).rejects.toThrow();
      },
    );
    expect(readFileSync(ks, "utf8")).toBe("FIXTURE_NOT_A_KEYSTORE");
    expect(readFileSync(pw, "utf8")).toBe("FIXTURE_NOT_A_PASSWORD");
    rmSync(home, { recursive: true, force: true });
    rmSync(pluginRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("keystore signer with an Aevum-shaped config naming non-pinned token/registry is refused at startup (no tools, no signing)", async () => {
    // A chain-44005 config naming fixture (non-pinned) token/registry is refused at startup by
    // assertPinnedAevumConfig, before any tool exists: the server never reaches a signing path.
    let started = false;
    await expect(
      withClient(
        "claude",
        {
          PROOFMETER_ENABLE_LIVE_SIGNING: "44005",
          PROOFMETER_SIGNER: "keystore",
          PROOFMETER_SESSION_ADDRESS: fx.accounts.claude.address,
          PROOFMETER_NETWORK_JSON: join(dir, "aevum-shaped.json"),
        },
        async () => {
          started = true;
        },
      ),
    ).rejects.toThrow(/network config for chain 44005 does not match the pinned deployment: token, registry/);
    expect(started).toBe(false);
  });

  it("does not write journals into PLUGIN_ROOT", async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), "pm-plug-empty-"));
    await withClient(
      "codex",
      {
        PLUGIN_ROOT: pluginRoot,
        PROOFMETER_SESSION_ADDRESS: fx.accounts.codex.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      },
      async (call) => {
        await call("get_budget");
      },
    );
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(pluginRoot)).toEqual([]);
    rmSync(pluginRoot, { recursive: true, force: true });
  });

  it("Codex get_budget writes only under plugin-data/codex on a restricted ~/.proofmeter", async () => {
    const home = mkdtempSync(join(tmpdir(), "pm-codex-only-"));
    const data = pluginData(home, "codex");
    mkdirSync(join(home, ".proofmeter", "sessions"), { recursive: true, mode: 0o700 });
    chmodSync(join(home, ".proofmeter"), 0o555);
    await withClient(
      "codex",
      {
        HOME: home,
        PROOFMETER_SESSION_ADDRESS: fx.accounts.codex.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
      },
      async (call) => {
        const r = await call("get_budget");
        expect(r.isError).toBe(false);
      },
    );
    chmodSync(join(home, ".proofmeter"), 0o700);
    expect(existsSync(join(data, "mcp-codex.sqlite"))).toBe(false);
    expect(existsSync(join(home, ".proofmeter", "ops.sqlite"))).toBe(false);
    expect(existsSync(join(home, ".proofmeter", "live"))).toBe(false);
    expect(existsSync(join(home, ".proofmeter", "plugin-data", "claude"))).toBe(false);
    expect(existsSync(join(data, `${fx.accounts.codex.address.toLowerCase()}.json`))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("missing plugin binding fails closed without creating a registry file", async () => {
    const home = mkdtempSync(join(tmpdir(), "pm-nobind-"));
    const data = pluginData(home, "codex");
    const sessions = join(home, ".proofmeter", "sessions");
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    const r = spawnSync(process.execPath, [join(ROOT, "plugins/codex/server/launch.mjs"), "codex"], {
      cwd: join(ROOT, "plugins/codex"),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PROOFMETER_SESSION_ADDRESS: fx.accounts.codex.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
        MCP_DB: join(data, "mcp-codex.sqlite"),
        OPS_DB: join(data, "ops-codex.sqlite"),
        PROOFMETER_DISAGREEMENT_DB: join(data, "disagreements-codex.sqlite"),
      },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Owner must create this file/);
    expect(existsSync(join(sessions, `${fx.accounts.codex.address.toLowerCase()}.json`))).toBe(false);
    expect(existsSync(join(data, `${fx.accounts.codex.address.toLowerCase()}.json`))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("same session with a second journal path fails closed (one binding)", async () => {
    const home = mkdtempSync(join(tmpdir(), "pm-dual-"));
    const data = pluginData(home, "codex");
    const sessions = join(home, ".proofmeter", "sessions");
    mkdirSync(join(home, ".proofmeter", "live"), { recursive: true });
    writeBinding(
      sessions,
      fx.accounts.codex.address,
      join(home, ".proofmeter", "live", "mcp-codex-aevum.sqlite"),
    );
    const r = spawnSync(process.execPath, [join(ROOT, "plugins/codex/server/launch.mjs"), "codex"], {
      cwd: join(ROOT, "plugins/codex"),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PROOFMETER_SESSION_ADDRESS: fx.accounts.codex.address,
        PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
        MCP_DB: join(data, "mcp-codex.sqlite"),
        OPS_DB: join(data, "ops-codex.sqlite"),
        PROOFMETER_DISAGREEMENT_DB: join(data, "disagreements-codex.sqlite"),
      },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/refusing to start/);
    expect(existsSync(join(data, `${fx.accounts.codex.address.toLowerCase()}.json`))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });
});

describe("plugin read-only on Anvil with unlocked accounts", () => {
  it("get_budget works and pay_and_call never sends eth_sendTransaction / eth_sendRawTransaction", async () => {
    const unlocked = await startAnvil();
    const home = mkdtempSync(join(tmpdir(), "pm-ro-home-"));
    const spy = { eth_sendTransaction: 0, eth_sendRawTransaction: 0 };
    let provider: Awaited<ReturnType<typeof buildProviderApp>> | undefined;
    let rpcSpy: ReturnType<typeof createServer> | undefined;
    try {
      const ufx = await deployFixture(unlocked.rpcUrl, {
        sessionAddresses: { claude: ANVIL_CLAUDE, codex: ANVIL_CODEX },
      });
      const tally = (body: unknown) => {
        const items = Array.isArray(body) ? body : [body];
        for (const it of items as { method?: string }[]) {
          if (it?.method === "eth_sendTransaction") spy.eth_sendTransaction++;
          if (it?.method === "eth_sendRawTransaction") spy.eth_sendRawTransaction++;
        }
      };
      rpcSpy = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", async () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            tally(JSON.parse(raw) as unknown);
          } catch {
            /* ignore */
          }
          const up = await fetch(unlocked.rpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: raw,
          });
          const text = await up.text();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(text);
        });
      });
      const spyHttp = rpcSpy;
      await new Promise<void>((r) => spyHttp.listen(0, "127.0.0.1", r));
      const spyUrl = `http://127.0.0.1:${(spyHttp.address() as AddressInfo).port}`;
      let quoteRequests = 0;
      const telemetry = new TelemetryStore(join(home, "ops.sqlite"));
      provider = buildProviderApp({
        cfg: { ...ufx.cfg, rpcUrl: spyUrl },
        publicClient: ufx.publicClient,
        serviceId: ufx.serviceId,
        dbPath: join(home, "provider.sqlite"),
        telemetry,
      });
      provider.addHook("onRequest", async (req) => {
        if (req.headers[PAYMENT_HEADERS.requestId] === undefined && req.url.startsWith("/v1/"))
          quoteRequests++;
      });
      await provider.listen({ port: 0, host: "127.0.0.1" });
      const providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
      writeFileSync(
        join(home, "network.json"),
        JSON.stringify({ ...ufx.cfg, rpcUrl: spyUrl, deploymentBlock: ufx.cfg.deploymentBlock.toString() }),
      );
      const before = await createPublicClient({
        chain: foundry,
        transport: http(unlocked.rpcUrl),
      }).getTransactionCount({
        address: ANVIL_CLAUDE,
      });
      await withClient(
        "claude",
        {
          HOME: home,
          PROOFMETER_SESSION_ADDRESS: ANVIL_CLAUDE,
          PROOFMETER_NETWORK_JSON: join(home, "network.json"),
          PROOFMETER_PROVIDER_URL: providerUrl,
        },
        async (call) => {
          const budget = await call("get_budget");
          expect(budget.isError).toBe(false);
          expect(budget.body.session).toMatchObject({ address: ANVIL_CLAUDE });
          const listed = (await call("list_services")).body as { services?: unknown[] };
          expect(listed.services).toBeDefined();
          await expect(call("pay_and_call", { resource: "/v1/market-data/ETH" })).rejects.toThrow();
          await expect(
            call("recover_payment", { requestId: `0x${"ab".repeat(32)}`, txHash: `0x${"cd".repeat(32)}` }),
          ).rejects.toThrow();
        },
      );
      expect(quoteRequests).toBe(0);
      const after = await createPublicClient({
        chain: foundry,
        transport: http(unlocked.rpcUrl),
      }).getTransactionCount({
        address: ANVIL_CLAUDE,
      });
      expect(after).toBe(before);
      expect(spy.eth_sendTransaction).toBe(0);
      expect(spy.eth_sendRawTransaction).toBe(0);
    } finally {
      await provider?.close();
      const closing = rpcSpy;
      await new Promise<void>((r) => (closing ? closing.close(() => r()) : r()));
      await unlocked.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("per-run live MCP path (not the plugin launcher)", () => {
  it("childEnv still forwards live-signing names for --mcp-config", () => {
    expect([...CHILD_ENV_ALLOWLIST]).toContain("PROOFMETER_ENABLE_LIVE_SIGNING");
    expect([...CHILD_ENV_ALLOWLIST]).toContain("PROOFMETER_KEYSTORE_PATH");
  });
});
