import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_SERVICE_ID, type NetworkConfig } from "@proofmeter/shared";
import {
  type Abi,
  type Account,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  type Hex,
  http,
  type PublicClient,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../../../contracts/out");

export function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  let j: { abi: Abi; bytecode: { object: Hex } };
  try {
    j = JSON.parse(readFileSync(resolve(OUT, file, `${name}.json`), "utf8"));
  } catch {
    throw new Error(`missing Foundry artifact ${file}/${name}: run \`forge build\` in contracts/ first`);
  }
  return { abi: j.abi, bytecode: j.bytecode.object };
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (typeof a === "object" && a ? res(a.port) : rej(new Error("no port"))));
    });
  });
}

export interface Anvil {
  rpcUrl: string;
  stop(): Promise<void>;
}

/** Starts a throwaway local anvil (chain id 31337 unless `chainId` is given, e.g. 44005 for H2 tests). */
export async function startAnvil(o: { chainId?: number } = {}): Promise<Anvil> {
  const port = await freePort();
  const chainId = String(o.chainId ?? 31337);
  const proc: ChildProcess = spawn("anvil", ["--port", String(port), "--silent", "--chain-id", chainId], {
    stdio: "ignore",
  });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
  for (let i = 0; i < 100; i++) {
    try {
      await client.getChainId();
      break;
    } catch {
      if (i === 99) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    rpcUrl,
    stop: () =>
      new Promise<void>((r) => {
        if (proc.exitCode !== null) return r();
        proc.once("exit", () => r());
        proc.kill("SIGTERM");
      }),
  };
}

/** Ephemeral account generated in memory for one test run. Never persisted or logged. */
export function ephemeralAccount(): Account {
  return privateKeyToAccount(generatePrivateKey());
}

export interface FixtureOptions {
  ownerCap?: bigint;
  deposit?: bigint;
  mint?: bigint;
  velocityCap?: bigint;
  halfLife?: bigint;
  price?: bigint;
  perTxCap?: bigint;
  sessionCap?: bigint;
  /** Create the two sessions for these addresses instead (e.g. anvil's unlocked dev accounts for the local demo). */
  sessionAddresses?: { claude: Address; codex: Address };
}

export interface FixtureAccounts {
  owner: Account;
  provider: Account;
  payee: Account;
  claude: Account;
  codex: Account;
  stranger: Account;
}

export interface Fixture {
  rpcUrl: string;
  cfg: NetworkConfig;
  publicClient: PublicClient;
  accounts: FixtureAccounts;
  serviceId: Hex;
  price: bigint;
  tokenAbi: Abi;
  /** Sends a transaction from a fixture account (used for Owner/provider actions in tests). */
  write(account: Account, address: Address, abi: Abi, functionName: string, args: unknown[]): Promise<Hex>;
  increaseTime(seconds: number): Promise<void>;
}

/** Fresh local deployment: mock 6-decimal tUSD8, ServiceRegistry, PolicyVault, demo service, two sessions. */
export async function deployFixture(rpcUrl: string, o: FixtureOptions = {}): Promise<Fixture> {
  const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) }) as PublicClient;
  const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(rpcUrl) });
  const accounts: FixtureAccounts = {
    owner: ephemeralAccount(),
    provider: ephemeralAccount(),
    payee: ephemeralAccount(),
    claude: ephemeralAccount(),
    codex: ephemeralAccount(),
    stranger: ephemeralAccount(),
  };
  for (const a of Object.values(accounts))
    await test.setBalance({ address: a.address, value: parseEther("10") });

  const deploy = async (acct: Account, art: { abi: Abi; bytecode: Hex }, args: unknown[] = []) => {
    const w = createWalletClient({ account: acct, chain: foundry, transport: http(rpcUrl) });
    const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (!r.contractAddress || r.status !== "success") throw new Error("deploy failed");
    return r.contractAddress;
  };
  const write = async (acct: Account, address: Address, abi: Abi, functionName: string, args: unknown[]) => {
    const w = createWalletClient({ account: acct, chain: foundry, transport: http(rpcUrl) });
    const { request } = await publicClient.simulateContract({
      account: acct,
      address,
      abi,
      functionName,
      args,
    });
    const hash = await w.writeContract(request);
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") {
      throw new Error(`${functionName} failed status=${r.status} block=${r.blockNumber} hash=${hash}`);
    }
    return hash;
  };

  const tokenArt = artifact("Tokens.sol", "MockUSD8");
  const regArt = artifact("ServiceRegistry.sol", "ServiceRegistry");
  const vaultArt = artifact("PolicyVault.sol", "PolicyVault");
  const startBlock = await publicClient.getBlockNumber();
  const token = await deploy(accounts.owner, tokenArt);
  const registry = await deploy(accounts.owner, regArt);
  const vault = await deploy(accounts.owner, vaultArt, [token, registry]);

  const price = o.price ?? 10_000n;
  const deposit = o.deposit ?? 50_000n;
  await write(accounts.owner, token, tokenArt.abi, "mint", [accounts.owner.address, o.mint ?? 100_000n]);
  await write(accounts.provider, registry, regArt.abi, "registerService", [
    DEMO_SERVICE_ID,
    accounts.payee.address,
    price,
  ]);
  await write(accounts.owner, token, tokenArt.abi, "approve", [vault, deposit]);
  await write(accounts.owner, vault, vaultArt.abi, "deposit", [deposit]);
  await write(accounts.owner, vault, vaultArt.abi, "setOwnerCap", [o.ownerCap ?? 30_000n]);
  await write(accounts.owner, vault, vaultArt.abi, "setVelocity", [
    o.velocityCap ?? 100_000n,
    o.halfLife ?? 3600n,
  ]);
  const now = (await publicClient.getBlock()).timestamp;
  const sessionKeys = o.sessionAddresses
    ? [o.sessionAddresses.claude, o.sessionAddresses.codex]
    : [accounts.claude.address, accounts.codex.address];
  for (const s of sessionKeys)
    await write(accounts.owner, vault, vaultArt.abi, "createSession", [
      s,
      o.perTxCap ?? 10_000n,
      o.sessionCap ?? 30_000n,
      now + 7n * 86400n,
      [DEMO_SERVICE_ID],
    ]);

  return {
    rpcUrl,
    cfg: {
      name: "Local Anvil",
      chainId: 31337,
      rpcUrl,
      vault,
      registry,
      token,
      tokenDecimals: 6,
      deploymentBlock: startBlock,
    },
    publicClient,
    accounts,
    serviceId: DEMO_SERVICE_ID,
    price,
    tokenAbi: tokenArt.abi,
    write,
    increaseTime: async (seconds: number) => {
      await test.increaseTime({ seconds });
      await test.mine({ blocks: 1 });
    },
  };
}
export { writeEphemeralKeystore } from "./keystore.js";
export { type RpcProxy, startRpcProxy } from "./rpc-proxy.js";
