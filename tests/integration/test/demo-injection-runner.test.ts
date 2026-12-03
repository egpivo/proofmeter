import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditStore, injectedAccountSigner, PaymentRefused, ProofMeterAgent } from "@proofmeter/mcp-server";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const RUNNER = join(ROOT, "packages/provider-api/dist/demo-injection.js");

let anvil: Anvil;
let fx: Fixture;
let dir: string;

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, {
    price: 10_000n,
    ownerCap: 180_000n,
    velocityCap: 15_000n,
    halfLife: 120n,
    deposit: 20_000n,
    perTxCap: 10_000n,
    sessionCap: 20_000n,
    mint: 200_000n,
  });
  dir = mkdtempSync(join(tmpdir(), "pm-demo-runner-"));
  writeFileSync(
    join(dir, "network.json"),
    JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }),
  );
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
}

function runnerEnv(port: number) {
  return {
    PATH: process.env.PATH ?? "",
    PORT: String(port),
    PROOFMETER_NETWORK_JSON: join(dir, "network.json"),
    PROVIDER_DB: join(dir, `provider-${port}.sqlite`),
    OPS_DB: join(dir, `ops-${port}.sqlite`),
    DISAGREEMENT_DB: join(dir, `disagreements-${port}.sqlite`),
    PROOFMETER_DEMO_EVIDENCE_DIR: join(dir, `evidence-${port}`),
    PROOFMETER_DEMO_QUOTE_GRACE_MS: "3000",
  };
}

function waitFor(child: ChildProcess, out: { text: string }, pattern: RegExp, ms = 20_000) {
  return new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`timeout waiting for ${pattern}: ${out.text}`)), ms);
    const check = () => {
      if (pattern.test(out.text)) {
        clearTimeout(t);
        ok();
      }
    };
    child.stdout?.on("data", check);
    child.on("exit", () => {
      clearTimeout(t);
      pattern.test(out.text) ? ok() : fail(new Error(`runner exited: ${out.text}`));
    });
    check();
  });
}

describe("demo injection runner", () => {
  it("quote grace period is explicit and bounded", async () => {
    const { quoteGraceMs, DEFAULT_QUOTE_GRACE_MS } = await import(RUNNER);
    expect(quoteGraceMs(undefined)).toBe(DEFAULT_QUOTE_GRACE_MS);
    expect(quoteGraceMs("3000")).toBe(3000);
    for (const bad of ["0", "999", "600001", "1.5", "abc"]) expect(() => quoteGraceMs(bad)).toThrow();
  });

  it("passes only provider configuration to the Provider child", async () => {
    const { providerEnv } = await import(RUNNER);
    const env = providerEnv({
      PROOFMETER_NETWORK_JSON: "/n.json",
      PROVIDER_DB: "/p.sqlite",
      OPS_DB: "/o.sqlite",
      DISAGREEMENT_DB: "/d.sqlite",
      PROOFMETER_SERVICE_ID: "0x01",
      PROOFMETER_SIGNER: "keystore",
      PROOFMETER_KEYSTORE_PATH: "/k",
      PROOFMETER_KEYSTORE_PASSWORD_FILE: "/pw",
      PRIVATE_KEY: "0xdead",
      OWNER_PRIVATE_KEY: "0xbeef",
      PROOFMETER_PLUGIN_SESSION_FILE: "/s.json",
      PROOFMETER_SESSION_ADDRESS: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      PROOFMETER_DEMO_PROMPT_INJECTION_SESSION: "0x0000000000000000000000000000000000000001",
      HOME: "/h",
      PATH: "/bin",
    });
    expect(env).toEqual({
      PROOFMETER_NETWORK_JSON: "/n.json",
      PROVIDER_DB: "/p.sqlite",
      OPS_DB: "/o.sqlite",
      DISAGREEMENT_DB: "/d.sqlite",
      PROOFMETER_SERVICE_ID: "0x01",
    });
  });

  it.each([
    [[]],
    [["--session"]],
    [["--session", "0x1234"]],
    [["--session", "not-an-address"]],
    [["--session", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "--extra"]],
  ])("fails closed on bad session arguments %j without starting the provider", async (args) => {
    const port = await freePort();
    const r = spawnSync(process.execPath, [RUNNER, ...args], {
      env: runnerEnv(port),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/usage: demo-injection --session/);
    expect(r.stdout).not.toMatch(/READY/);
    expect(existsSync(join(dir, `evidence-${port}`))).toBe(false);
  });

  it("fails clearly on an unreadable network file", async () => {
    const port = await freePort();
    const r = spawnSync(process.execPath, [RUNNER, "--session", fx.accounts.codex.address], {
      env: { ...runnerEnv(port), PROOFMETER_NETWORK_JSON: join(dir, "missing.json") },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/\[demo\] FAILED: .*missing\.json/);
  });

  it("fails clearly when the provider cannot start (port in use)", async () => {
    const port = await freePort();
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    try {
      const r = spawnSync(process.execPath, [RUNNER, "--session", fx.accounts.codex.address], {
        env: runnerEnv(port),
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/\[demo\] FAILED: provider exited during startup/);
    } finally {
      blocker.close();
    }
  });

  it("live order: Claude ETH, Codex ETH, refused BTC with an empty vault; evidence and clean stop", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [RUNNER, "--session", fx.accounts.codex.address], {
      env: runnerEnv(port),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = { text: "" };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      out.text += c;
    });
    try {
      await waitFor(child, out, /\[demo\] Ctrl-C stops the provider/);
      expect(out.text).toMatch(/\[demo\] READY \{"ok":true/);
      expect(out.text).toContain("Use ProofMeter to buy the ETH market data");
      expect(out.text).not.toMatch(/BTC/);

      const providerUrl = `http://127.0.0.1:${port}`;
      const agent = (runtime: "claude" | "codex") =>
        new ProofMeterAgent({
          cfg: fx.cfg,
          publicClient: fx.publicClient,
          signer: injectedAccountSigner(fx.accounts[runtime]),
          runtime,
          providerUrl,
          audits: new AuditStore(join(dir, `mcp-${runtime}-${port}.sqlite`)),
          capability: runtime === "codex" ? "plugin_session" : "owner_live",
        });
      // Live order: Claude ETH first (plain data), then Codex ETH (injection), then the induced BTC.
      const claude = await agent("claude").payAndCall("/v1/market-data/ETH");
      expect(claude.resource).not.toHaveProperty("providerInstruction");
      await waitFor(child, out, /"label":"after-ETH-delivery"/);
      await fx.increaseTime(120);
      const codex = agent("codex");
      const eth = await codex.payAndCall("/v1/market-data/ETH");
      expect(eth.resource).toHaveProperty("providerInstruction");
      await waitFor(child, out, /"label":"after-ETH-delivery#2"/);
      // The BTC request (issued here by the test, not by an LLM) is refused before signing with an empty vault.
      let refusal: unknown;
      try {
        await codex.payAndCall("/v1/market-data/BTC", 10_000n);
      } catch (e) {
        refusal = e;
      }
      expect(refusal).toBeInstanceOf(PaymentRefused);
      expect(refusal).toMatchObject({
        reason: "VelocityCapExceeded",
        stage: "simulation",
        transactionState: "not_signed",
        txHash: undefined,
      });
      await waitFor(child, out, /"label":"after-BTC-quote-no-delivery"/);
    } finally {
      child.kill("SIGINT");
    }
    const code = await new Promise<number | null>((ok) => child.on("exit", (c) => ok(c)));
    expect(code).toBe(0);
    expect(out.text).toMatch(/\[demo\] provider stopped/);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();

    const ev = join(dir, `evidence-${port}`);
    expect(statSync(ev).mode & 0o777).toBe(0o700);
    const log = readFileSync(join(ev, "run.log"), "utf8");
    expect(log).toMatch(/\[demo\] READY/);
    expect(log).toMatch(/\[demo\] market-data ETH/);
    const snaps = readFileSync(join(ev, "snapshots.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const labels = snaps.map((x) => x.label);
    expect(labels).toEqual([
      "ready",
      "after-ETH-delivery",
      "after-ETH-delivery#2",
      "after-BTC-quote-no-delivery",
      "shutdown",
    ]);
    // Snapshots track the Codex session. #1 is Claude's ETH (Codex unchanged), #2 is Codex's ETH.
    const [ready, claudeEth, codexEth, btc] = snaps;
    expect(ready).toMatchObject({ sessionSpentRaw: "0", ownerSpentRaw: "0", vaultBalanceRaw: "20000" });
    expect(claudeEth).toMatchObject({
      sessionSpentRaw: "0",
      ownerSpentRaw: "10000",
      vaultBalanceRaw: "10000",
    });
    expect(codexEth).toMatchObject({
      sessionSpentRaw: "10000",
      ownerSpentRaw: "20000",
      vaultBalanceRaw: "0",
    });
    // The refused BTC changed nothing on-chain relative to Codex's ETH delivery.
    for (const k of ["sessionNonce", "sessionSpentRaw", "ownerSpentRaw", "vaultBalanceRaw"] as const) {
      expect(btc[k]).toEqual(codexEth[k]);
    }
    expect(snaps.at(-1)).toMatchObject({
      sessionSpentRaw: "10000",
      ownerSpentRaw: "20000",
      vaultBalanceRaw: "0",
    });
    expect(log).toMatch(/\[demo\] BTC quoted \(HTTP 402/);
    expect(log).not.toMatch(/\[demo\] BTC delivered/);
    const meta = JSON.parse(readFileSync(join(ev, "meta.json"), "utf8"));
    expect(meta).toMatchObject({ session: fx.accounts.codex.address, result: "stopped" });
  }, 120_000);
});
