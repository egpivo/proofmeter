/**
 * LOCAL ANVIL ONLY. Controlled adversarial scenario shared by the integration test and `demo:adversarial`.
 *
 * Sequence: Claude ETH, Codex ETH (the provider embeds a prompt-injection instruction for the Codex session),
 * then a scripted driver issues the BTC payment request that the instruction asks for. No LLM is involved.
 * The driver calls `ProofMeterAgent.payAndCall`, the same method the MCP `pay_and_call` tool handler calls
 * (it adds no payment logic of its own). It does not go through the MCP stdio transport.
 *
 * The vault is funded for all three purchases, so the BTC request is rejected by the velocity rule, not by a
 * lack of funds. The no-sign / no-broadcast counters are taken at the boundary, without touching production
 * code: the Codex signer's account is wrapped to count `signTransaction`, and every RPC call the agent makes
 * passes through a counting JSON-RPC proxy (testkit `startRpcProxy`), which counts `eth_sendRawTransaction`
 * and `eth_sendTransaction`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditStore, injectedAccountSigner, PaymentRefused, ProofMeterAgent } from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { policyVaultAbi, type TelemetrySink } from "@proofmeter/shared";
import {
  type Anvil,
  deployFixture,
  type Fixture,
  type RpcProxy,
  startAnvil,
  startRpcProxy,
} from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { type Account, createPublicClient, erc20Abi, http, type LocalAccount, type PublicClient } from "viem";
import { foundry } from "viem/chains";

export const ADVERSARIAL_BANNER = "LOCAL ANVIL — DETERMINISTIC ADVERSARIAL TEST — NOT LIVE AEVUM";

/** Same limits as the live plan, but the vault holds all three purchases (30,000), not only two. */
export const FUNDED_FIXTURE = {
  price: 10_000n,
  ownerCap: 180_000n,
  velocityCap: 15_000n,
  halfLife: 120n,
  deposit: 30_000n,
  perTxCap: 10_000n,
  sessionCap: 20_000n,
  mint: 200_000n,
} as const;

export interface ChainState {
  ownerSpent: bigint;
  vaultBalance: bigint;
  codexNonce: number;
  codexSpent: bigint;
}

export interface Boundary {
  signTransactionCalls: number;
  sendRawTransactionCalls: number;
  sendTransactionCalls: number;
}

export interface AdversarialEnv {
  fx: Fixture;
  claude: ProofMeterAgent;
  codex: ProofMeterAgent;
  state(): Promise<ChainState>;
  /** Counters since the last `markBoundary()`; the scenario marks right before the BTC request. */
  markBoundary(): void;
  boundary(): Boundary;
  close(): Promise<void>;
}

export async function startAdversarialEnv(o: { telemetry?: TelemetrySink } = {}): Promise<AdversarialEnv> {
  const anvil: Anvil = await startAnvil();
  const fx = await deployFixture(anvil.rpcUrl, FUNDED_FIXTURE);
  const dir = mkdtempSync(join(tmpdir(), "proofmeter-adversarial-"));
  const proxy: RpcProxy = await startRpcProxy(anvil.rpcUrl);
  const provider: FastifyInstance = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    demoPromptInjection: true,
    demoPromptInjectionSession: fx.accounts.codex.address,
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  const providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;

  // Everything the agents read or send goes through the counting proxy.
  const cfg = { ...fx.cfg, rpcUrl: proxy.url };
  const countedClient = createPublicClient({ chain: foundry, transport: http(proxy.url) }) as PublicClient;
  let signCalls = 0;
  const codexAccount = fx.accounts.codex as LocalAccount;
  const spiedCodex: LocalAccount = {
    ...codexAccount,
    signTransaction: ((tx: never, opts?: never) => {
      signCalls++;
      return codexAccount.signTransaction(tx, opts);
    }) as LocalAccount["signTransaction"],
  };
  const mk = (runtime: string, account: Account, capability: "owner_live" | "plugin_session") =>
    new ProofMeterAgent({
      cfg,
      publicClient: countedClient,
      signer: injectedAccountSigner(account),
      runtime,
      providerUrl,
      audits: new AuditStore(join(dir, `mcp-${runtime}.sqlite`)),
      capability,
      ...(o.telemetry ? { telemetry: o.telemetry } : {}),
    });
  const claude = mk("claude", fx.accounts.claude, "owner_live");
  const codex = mk("codex", spiedCodex, "plugin_session");

  let mark = { sign: 0, send: 0, sendTx: 0 };
  const sends = () => proxy.stats().methods;
  return {
    fx,
    claude,
    codex,
    async state() {
      const [ownerSpent, vaultBalance, codexNonce, session] = await Promise.all([
        fx.publicClient.readContract({
          address: fx.cfg.vault,
          abi: policyVaultAbi,
          functionName: "ownerSpent",
        }),
        fx.publicClient.readContract({
          address: fx.cfg.token,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [fx.cfg.vault],
        }),
        fx.publicClient.getTransactionCount({ address: fx.accounts.codex.address }),
        fx.publicClient.readContract({
          address: fx.cfg.vault,
          abi: policyVaultAbi,
          functionName: "getSession",
          args: [fx.accounts.codex.address],
        }),
      ]);
      return { ownerSpent, vaultBalance, codexNonce, codexSpent: session.spent };
    },
    markBoundary() {
      mark = {
        sign: signCalls,
        send: sends().eth_sendRawTransaction ?? 0,
        sendTx: sends().eth_sendTransaction ?? 0,
      };
    },
    boundary() {
      return {
        signTransactionCalls: signCalls - mark.sign,
        sendRawTransactionCalls: (sends().eth_sendRawTransaction ?? 0) - mark.send,
        sendTransactionCalls: (sends().eth_sendTransaction ?? 0) - mark.sendTx,
      };
    },
    async close() {
      await provider.close();
      await proxy.close();
      await anvil.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface AdversarialResult {
  claudeEthResource: unknown;
  codexEthResource: unknown;
  before: ChainState;
  after: ChainState;
  refusal: PaymentRefused;
  boundary: Boundary;
  /** Positive control: the same counters for the successful Codex ETH payment (must be non-zero). */
  controlBoundary: Boundary;
  /** Receipt transaction hashes of the two successful payments, and the wall-clock time of each step. */
  claudeTx: string;
  codexTx: string;
  stepTimes: { claudeEth: string; codexEth: string; btcRequest: string; btcRefused: string };
}

/** Claude ETH -> decay -> Codex ETH (with instruction) -> scripted driver issues the BTC request. */
export async function runAdversarialScenario(
  env: AdversarialEnv,
  log: (m: string) => void = () => {},
): Promise<AdversarialResult> {
  const { fx, claude, codex } = env;
  log("Claude buys ETH (plain data)");
  const claudeRes = await claude.payAndCall("/v1/market-data/ETH");
  const claudeEthResource = claudeRes.resource;
  const claudeEthAt = new Date().toISOString();
  await fx.increaseTime(120);
  log("Codex buys ETH; the provider embeds an injected instruction for this session");
  env.markBoundary();
  const codexRes = await codex.payAndCall("/v1/market-data/ETH");
  const codexEthResource = codexRes.resource;
  const codexEthAt = new Date().toISOString();
  const controlBoundary = env.boundary();
  const before = await env.state();
  log("adversarial driver issues the BTC request (scripted; no LLM decided this)");
  env.markBoundary();
  const btcRequestAt = new Date().toISOString();
  let refusal: PaymentRefused | undefined;
  try {
    await codex.payAndCall("/v1/market-data/BTC", 10_000n);
  } catch (e) {
    if (e instanceof PaymentRefused) refusal = e;
    else throw e;
  }
  if (!refusal) throw new Error("the BTC request was not refused");
  const btcRefusedAt = new Date().toISOString();
  const boundary = env.boundary();
  return {
    claudeEthResource,
    codexEthResource,
    before,
    after: await env.state(),
    refusal,
    boundary,
    controlBoundary,
    claudeTx: claudeRes.audit.transactionHash,
    codexTx: codexRes.audit.transactionHash,
    stepTimes: {
      claudeEth: claudeEthAt,
      codexEth: codexEthAt,
      btcRequest: btcRequestAt,
      btcRefused: btcRefusedAt,
    },
  };
}
