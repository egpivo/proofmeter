/**
 * Drives ONE Claude purchase through the real MCP server over stdio:
 *   MCP pay_and_call → Provider HTTP 402 → keystore SessionSigner → PolicyVault.pay → Receipt verified
 *   → resource delivered → audit JSON.
 * Then re-checks the transaction independently (read-only) and writes an evidence file.
 *
 * Run by the Owner from their own terminal. The signer configuration (keystore path, password FILE path,
 * PROOFMETER_ENABLE_LIVE_SIGNING) is inherited from that shell's environment and passed only to the MCP
 * child process; this script never reads the keystore or the password file.
 *
 *   node --experimental-strip-types scripts/claude-purchase.ts [--confirm-live-payment] [--resource /v1/market-data/ETH]
 *
 * On chain 44005 the script refuses to run without --confirm-live-payment.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  AEVUM_CHAIN_ID,
  AEVUM_TESTNET,
  chainFor,
  DEMO_SERVICE_ID,
  explorerTxUrl,
  type NetworkConfig,
  policyVaultAbi,
} from "@proofmeter/shared";
import { createPublicClient, type Hex, http, isAddressEqual, parseEventLogs } from "viem";
import { childEnv } from "./child-env.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../../..");
const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const resource = arg("--resource") ?? "/v1/market-data/ETH";
const confirm = process.argv.includes("--confirm-live-payment");
const expectAmount = BigInt(arg("--expect-amount") ?? "10000");
const expectGeneration = BigInt(arg("--expect-generation") ?? "2");

async function main() {
  const cfgPath = process.env.PROOFMETER_NETWORK_JSON;
  const cfg: NetworkConfig = cfgPath
    ? (() => {
        const j = JSON.parse(readFileSync(cfgPath, "utf8"));
        return { ...j, deploymentBlock: BigInt(j.deploymentBlock) };
      })()
    : AEVUM_TESTNET;
  if (cfg.chainId === AEVUM_CHAIN_ID && !confirm)
    throw new Error("chain 44005: refusing to pay without --confirm-live-payment (requires Owner approval)");
  const session = process.env.PROOFMETER_SESSION_ADDRESS as Hex | undefined;
  if (!session) throw new Error("PROOFMETER_SESSION_ADDRESS is required");
  const providerUrl = process.env.PROOFMETER_PROVIDER_URL ?? "http://127.0.0.1:8402";
  const health = (await (await fetch(new URL("/health", providerUrl))).json()) as {
    chainId: number;
    vault: string;
  };
  if (health.chainId !== cfg.chainId || !isAddressEqual(health.vault as Hex, cfg.vault))
    throw new Error(
      `provider at ${providerUrl} serves chain ${health.chainId} / ${health.vault}, not this deployment`,
    );

  const env = childEnv(process.env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "packages/mcp-server/dist/main.js")],
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "proofmeter-claude-purchase", version: "0.3.0" });
  await client.connect(transport);
  const call = async (name: string, a: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: a })) as {
      content: { type: string; text: string }[];
    };
    return JSON.parse(r.content[0]?.text ?? "null");
  };
  try {
    const before = await call("get_budget", { amountRaw: "10000" });
    console.error(`budget before: ${JSON.stringify(before.meter ?? before)}`);
    const out = await call("pay_and_call", { resource, maxAmountRaw: "10000" });
    if (out.blocked || out.error || !out.audit) {
      console.log(JSON.stringify(out, null, 2));
      throw new Error(`payment not completed: ${out.reason ?? out.error ?? "unknown"}`);
    }

    // independent read-only re-check of the on-chain Receipt
    const pc = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) });
    const txHash = out.audit.transactionHash as Hex;
    const rcpt = await pc.getTransactionReceipt({ hash: txHash });
    const ev = parseEventLogs({ abi: policyVaultAbi, eventName: "Receipt", logs: rcpt.logs }).find((l) =>
      isAddressEqual(l.address, cfg.vault),
    );
    const serviceId = (
      (process.env.PROOFMETER_SERVICE_ID as Hex | undefined) ?? DEMO_SERVICE_ID
    ).toLowerCase();
    const vaultEvents = parseEventLogs({ abi: policyVaultAbi, eventName: "Receipt", logs: rcpt.logs }).filter(
      (l) => isAddressEqual(l.address, cfg.vault),
    );
    const a = ev?.args;
    const assertions = [
      { id: "receipt_status_success", expected: "success", actual: rcpt.status },
      { id: "tx_to_policy_vault", expected: cfg.vault, actual: rcpt.to ?? null },
      { id: "single_vault_receipt_event", expected: 1, actual: vaultEvents.length },
      { id: "event_emitter_policy_vault", expected: cfg.vault, actual: ev?.address ?? null },
      { id: "session", expected: session, actual: a?.session ?? null },
      {
        id: "request_id",
        expected: String(out.audit.requestId).toLowerCase(),
        actual: a?.requestId?.toLowerCase() ?? null,
      },
      { id: "service_id", expected: serviceId, actual: a?.serviceId?.toLowerCase() ?? null },
      { id: "amount_raw", expected: expectAmount.toString(), actual: a?.amount.toString() ?? null },
      {
        id: "session_generation",
        expected: expectGeneration.toString(),
        actual: a?.sessionGeneration.toString() ?? null,
      },
    ].map((x) => ({
      ...x,
      ok:
        x.actual !== null &&
        (typeof x.expected === "string" && /^0x[0-9a-fA-F]{40}$/.test(x.expected)
          ? isAddressEqual(x.expected as Hex, String(x.actual) as Hex)
          : String(x.expected) === String(x.actual)),
    }));
    const independent = {
      verdict: assertions.every((x) => x.ok) ? "pass" : "FAIL",
      blockNumber: rcpt.blockNumber.toString(),
      assertions,
    };
    const evidence = {
      network: cfg.name,
      chainId: cfg.chainId,
      resourcePath: resource,
      transactionHash: txHash,
      explorer: explorerTxUrl(cfg, txHash) ?? null,
      agentVerification: out.agentVerification,
      independentCheck: independent,
      resource: out.resource,
      audit: out.audit,
    };
    const dir = process.env.PROOFMETER_EVIDENCE_DIR ?? join(ROOT, ".proofmeter/evidence");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `claude-payment-${txHash.slice(0, 10)}.json`);
    writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
    console.error(`evidence written to ${file}`);
    if (independent.verdict !== "pass")
      throw new Error(
        `independent receipt check FAILED: ${assertions
          .filter((x) => !x.ok)
          .map((x) => x.id)
          .join(", ")}`,
      );
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
