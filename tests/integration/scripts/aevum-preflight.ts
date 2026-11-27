/**
 * READ-ONLY Aevum Testnet preflight for the first live Claude payment.
 *
 * Uses only eth_chainId, eth_blockNumber, eth_getBlock, eth_getCode, eth_call (incl. a simulated pay())
 * and eth_getBalance. It creates no wallet client, loads no key, reads no keystore, and broadcasts nothing.
 * The provider leg is exercised in-process: GET /v1/market-data/ETH must answer HTTP 402.
 *
 *   node --experimental-strip-types scripts/aevum-preflight.ts [--json out.json]
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProviderApp } from "@proofmeter/provider-api";
import {
  AEVUM_TESTNET,
  BlockscoutExplorer,
  chainFor,
  DEMO_SERVICE_ID,
  PaymentRequiredBodySchema,
  policyVaultAbi,
  serviceRegistryAbi,
} from "@proofmeter/shared";
import {
  type Address,
  createPublicClient,
  erc20Abi,
  formatEther,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type PublicClient,
} from "viem";
import { readinessSnapshot } from "../src/readiness-snapshot.ts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "../../..");
const cfg = AEVUM_TESTNET;
const A = {
  owner: "0x2C58AfB04FD526618F06006C39EE5923b546C716",
  provider: "0x77368178B4247Da9e91f4A536684007fc447266A",
  payee: "0xf59842502bBcD4a20E28B7Cb907FC5ec78934346",
  claude: "0xaFF4162a12273309944E3a9E018b9e3E1c269eCA",
  codex: "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F",
} as const satisfies Record<string, Address>;

const client = createPublicClient({ chain: chainFor(cfg), transport: http(cfg.rpcUrl) }) as PublicClient;
const checks: { id: string; ok: boolean; detail: string }[] = [];
const check = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });

/** Runtime code with immutable slots zeroed, compared to the local Foundry artifact. */
function normalizedArtifact(file: string, name: string) {
  const j = JSON.parse(readFileSync(join(ROOT, "contracts/out", file, `${name}.json`), "utf8"));
  const refs = Object.values(j.deployedBytecode.immutableReferences ?? {}).flat() as {
    start: number;
    length: number;
  }[];
  return { code: j.deployedBytecode.object as Hex, refs };
}
function zeroImmutables(code: Hex, refs: { start: number; length: number }[]): Hex {
  const b = Buffer.from(code.slice(2), "hex");
  for (const r of refs) b.fill(0, r.start, r.start + r.length);
  return `0x${b.toString("hex")}`;
}

async function main() {
  const out: Record<string, unknown> = { network: cfg.name, rpc: cfg.rpcUrl, readOnly: true };

  // 1. chain and RPC
  const chainId = await client.getChainId();
  const block = await client.getBlock({ blockTag: "latest" });
  check("chain_id", chainId === 44005, `eth_chainId = ${chainId}`);
  out.block = { number: block.number.toString(), timestamp: Number(block.timestamp) };
  // Every read below, and the simulated pay(), is pinned to this one block.
  const at = { blockNumber: block.number } as const;

  // 2. bytecode
  for (const [label, addr, file, name] of [
    ["ServiceRegistry", cfg.registry, "ServiceRegistry.sol", "ServiceRegistry"],
    ["PolicyVault", cfg.vault, "PolicyVault.sol", "PolicyVault"],
  ] as const) {
    const onchain = (await client.getCode({ address: addr, ...at })) ?? "0x";
    const art = normalizedArtifact(file, name);
    const match =
      zeroImmutables(onchain, art.refs).toLowerCase() === zeroImmutables(art.code, art.refs).toLowerCase();
    check(
      `bytecode_${label}`,
      match,
      `${onchain.length / 2 - 1} bytes, keccak ${keccak256(onchain).slice(0, 18)}…, matches local build (immutables masked): ${match}`,
    );
  }
  const tokenCode = (await client.getCode({ address: cfg.token, ...at })) ?? "0x";
  check("bytecode_token", tokenCode.length > 2, `tUSD8 has ${tokenCode.length / 2 - 1} bytes of code`);

  // 3. token
  const tok = { address: cfg.token, abi: erc20Abi } as const;
  const [decimals, symbol] = await Promise.all([
    client.readContract({ ...tok, functionName: "decimals", ...at }),
    client.readContract({ ...tok, functionName: "symbol", ...at }),
  ]);
  check("token_decimals", decimals === 6, `${symbol} decimals = ${decimals}`);

  // 4. vault configuration
  const v = { address: cfg.vault, abi: policyVaultAbi } as const;
  const r = <T>(functionName: string, args: unknown[] = []) =>
    client.readContract({ ...v, functionName, args, ...at } as never) as Promise<T>;
  const [owner, vToken, vRegistry, ownerCap, ownerSpent, baseVelocityCap, halfLife, acc, attestor, maxTier] =
    await Promise.all([
      r<Address>("owner"),
      r<Address>("token"),
      r<Address>("registry"),
      r<bigint>("ownerCap"),
      r<bigint>("ownerSpent"),
      r<bigint>("baseVelocityCap"),
      r<bigint>("halfLife"),
      r<bigint>("currentAccumulator"),
      r<Address>("attestor"),
      r<number>("maxTier"),
    ]);
  check("vault_owner", isAddressEqual(owner, A.owner), `owner() = ${owner}`);
  check(
    "vault_wiring",
    isAddressEqual(vToken, cfg.token) && isAddressEqual(vRegistry, cfg.registry),
    `token() = ${vToken}, registry() = ${vRegistry}`,
  );
  check(
    "tier0_only",
    attestor === "0x0000000000000000000000000000000000000000",
    `attestor = ${attestor} (tier 0 only)`,
  );
  out.vault = {
    ownerCap: ownerCap.toString(),
    ownerSpent: ownerSpent.toString(),
    ownerHeadroom: (ownerCap - ownerSpent).toString(),
    baseVelocityCap: baseVelocityCap.toString(),
    halfLifeSec: Number(halfLife),
    currentAccumulatorUD60x18: acc.toString(),
    attestor,
    maxTier: Number(maxTier),
  };

  // 5. balances (tUSD8 raw, 6 dp; native tQDAY)
  const bal = async (a: Address) =>
    (await client.readContract({ ...tok, functionName: "balanceOf", args: [a], ...at })).toString();
  const nat = async (a: Address) => formatEther(await client.getBalance({ address: a, ...at }));
  out.balances = {
    tUSD8: {
      vault: await bal(cfg.vault),
      owner: await bal(A.owner),
      payee: await bal(A.payee),
      ownerAllowanceToVault: (
        await client.readContract({ ...tok, functionName: "allowance", args: [A.owner, cfg.vault], ...at })
      ).toString(),
    },
    tQDAY: { owner: await nat(A.owner), claude: await nat(A.claude), codex: await nat(A.codex) },
  };

  // 6. service
  const [svcProvider, svcPayee, svcPrice, svcVersion, svcActive] = await client.readContract({
    address: cfg.registry,
    abi: serviceRegistryAbi,
    functionName: "getService",
    args: [DEMO_SERVICE_ID],
    ...at,
  });
  check("service_active", svcActive, `demo service active = ${svcActive}`);
  check(
    "service_terms",
    isAddressEqual(svcProvider, A.provider) &&
      isAddressEqual(svcPayee, A.payee) &&
      svcPrice === 10_000n &&
      svcVersion === 1,
    `provider ${svcProvider}, payee ${svcPayee}, price ${svcPrice}, version ${svcVersion}`,
  );

  // 7-8. sessions: readiness and a simulated pay() from the same block snapshot (src/readiness-snapshot.ts)
  const sessions: Record<string, unknown> = {};
  for (const name of ["claude", "codex"] as const) {
    const snap = await readinessSnapshot(client, cfg, A[name], DEMO_SERVICE_ID, block.number);
    const s = snap.input.session;
    sessions[name] = {
      address: A[name],
      perTxCap: s.perTxCap.toString(),
      sessionCap: s.sessionCap.toString(),
      spent: s.spent.toString(),
      expiry: s.expiry,
      expiresInSec: s.expiry - snap.input.now,
      generation: s.generation.toString(),
      revoked: s.revoked,
      demoServiceAllowed: snap.input.serviceAllowed,
      ...snap.readiness,
      paySimulation: snap.simulation,
    };
    if (name === "claude") {
      out.claudePaySimulation = snap.simulation;
      // Same block, same serviceId/price/version. An RPC or undecodable failure never counts as agreement.
      check(
        "readiness_matches_simulation",
        snap.consistent,
        `block ${snap.blockNumber}, service price ${snap.service.price} v${snap.service.version}: canPayNow=${snap.readiness.canPayNow} blockers=[${snap.readiness.blockers.join(",")}]; simulated pay() ${snap.simulation.result === "would succeed" ? "would succeed" : `${snap.simulation.result} ${snap.simulation.error}`}`,
      );
    }
  }
  out.sessions = sessions;

  // 9. provider HTTP 402 leg, in-process, read-only client, temp databases
  const tmp = mkdtempSync(join(tmpdir(), "pm-preflight-"));
  try {
    const app = buildProviderApp({
      cfg,
      // H5 is mandatory on Aevum; the 402 leg never reaches the explorer
      explorer: new BlockscoutExplorer({ origin: cfg.explorerUrl as string }),
      publicClient: client,
      serviceId: DEMO_SERVICE_ID,
      dbPath: join(tmp, "p.sqlite"),
    });
    const res = await app.inject({ method: "GET", url: "/v1/market-data/ETH" });
    const body = PaymentRequiredBodySchema.safeParse(res.json());
    const q = body.success ? body.data.requirement : undefined;
    check(
      "provider_http_402",
      res.statusCode === 402 &&
        !!q &&
        q.chainId === 44005 &&
        isAddressEqual(q.vault as Address, cfg.vault) &&
        BigInt(q.amountRaw) === svcPrice &&
        q.serviceVersion === svcVersion,
      `status ${res.statusCode}; requirement chain ${q?.chainId}, amount ${q?.amountRaw}, version ${q?.serviceVersion}`,
    );
    await app.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 10. MCP signer configuration (environment only; never opens the keystore or password file)
  const env = process.env;
  const fileState = (p?: string) => {
    if (!p) return "unset";
    try {
      const st = statSync(p);
      return `present, mode ${(st.mode & 0o777).toString(8)}${(st.mode & 0o077) === 0 ? "" : " (TOO OPEN: chmod 600)"}`;
    } catch {
      return "missing";
    }
  };
  out.mcpSigner = {
    PROOFMETER_SIGNER: env.PROOFMETER_SIGNER ?? "unset (anvil-unlocked default: refuses 44005)",
    PROOFMETER_SESSION_ADDRESS: env.PROOFMETER_SESSION_ADDRESS ?? "unset",
    PROOFMETER_KEYSTORE_PATH: fileState(env.PROOFMETER_KEYSTORE_PATH),
    PROOFMETER_KEYSTORE_PASSWORD_FILE: fileState(env.PROOFMETER_KEYSTORE_PASSWORD_FILE),
    PROOFMETER_ENABLE_LIVE_SIGNING: env.PROOFMETER_ENABLE_LIVE_SIGNING ?? "unset (live signing disabled)",
  };

  out.checks = checks;
  out.allChecksPassed = checks.every((c) => c.ok);
  const json = JSON.stringify(out, null, 2);
  const i = process.argv.indexOf("--json");
  if (i > 0 && process.argv[i + 1]) writeFileSync(process.argv[i + 1] as string, `${json}\n`);
  console.log(json);
  // Any failed check is a failed preflight: nonzero exit, so scripts and humans cannot miss it.
  if (!out.allChecksPassed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
