import { AEVUM_TESTNET, policyVaultAbi } from "@proofmeter/shared";
import { type Address, createPublicClient, custom, erc20Abi, getAddress, type Hex, numberToHex } from "viem";
import type { PolicyChainView } from "./flow.js";
import type { PlannedTx } from "./onboarding.js";

/** Minimal EIP-1193 provider (MetaMask and compatible injected wallets). */
export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: "accountsChanged" | "chainChanged", handler: (...args: unknown[]) => void): void;
  removeListener?(event: "accountsChanged" | "chainChanged", handler: (...args: unknown[]) => void): void;
}

export function injectedWallet(): Eip1193 {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (!eth) throw new Error("No browser wallet found. Install MetaMask (or another injected wallet).");
  return eth;
}

export async function connect(eth: Eip1193): Promise<Address> {
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw new Error("The wallet returned no account");
  return getAddress(accounts[0]);
}

/** Switch to the Aevum testnet (adding it to the wallet if needed). */
export async function ensureChain(eth: Eip1193, chainId: number): Promise<void> {
  const hex = numberToHex(chainId);
  if ((await eth.request({ method: "eth_chainId" })) === hex) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902 || chainId !== AEVUM_TESTNET.chainId) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: hex,
          chainName: AEVUM_TESTNET.name,
          nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
          rpcUrls: [AEVUM_TESTNET.rpcUrl],
          ...(AEVUM_TESTNET.explorerUrl ? { blockExplorerUrls: [AEVUM_TESTNET.explorerUrl] } : {}),
        },
      ],
    });
  }
  if ((await eth.request({ method: "eth_chainId" })) !== hex)
    throw new Error(`Switch your wallet to chain ${chainId}`);
}

export async function personalSign(eth: Eip1193, account: Address, message: string): Promise<Hex> {
  return (await eth.request({ method: "personal_sign", params: [message, account] })) as Hex;
}

/** Sends one planned transaction from the Owner wallet (legacy type on Aevum, which QDay requires). */
export async function sendPlanned(eth: Eip1193, from: Address, chainId: number, tx: PlannedTx): Promise<Hex> {
  await ensureChain(eth, chainId);
  const params: Record<string, string> = { from, data: tx.data };
  if (tx.to) params.to = tx.to;
  if (chainId === AEVUM_TESTNET.chainId) params.type = "0x0";
  return (await eth.request({ method: "eth_sendTransaction", params: [params] })) as Hex;
}

export async function waitForReceipt(eth: Eip1193, hash: Hex) {
  const client = createPublicClient({ transport: custom(eth) });
  const r = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") throw new Error(`Transaction ${hash} failed on chain`);
  return r;
}

/** Chain reads for onboarding reconciliation, through the Owner's wallet RPC. */
export function policyChainView(
  eth: Eip1193,
  a: { token: Address; vault: Address; owner: Address; session: Address },
): PolicyChainView {
  const c = createPublicClient({ transport: custom(eth) });
  const vault = { address: a.vault, abi: policyVaultAbi } as const;
  return {
    allowance: () =>
      c.readContract({
        address: a.token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [a.owner, a.vault],
      }),
    vaultTokenBalance: () =>
      c.readContract({ address: a.token, abi: erc20Abi, functionName: "balanceOf", args: [a.vault] }),
    ownerCap: () => c.readContract({ ...vault, functionName: "ownerCap" }),
    velocity: async () => ({
      cap: await c.readContract({ ...vault, functionName: "baseVelocityCap" }),
      halfLife: await c.readContract({ ...vault, functionName: "halfLife" }),
    }),
    session: async () => {
      const s = await c.readContract({ ...vault, functionName: "getSession", args: [a.session] });
      return { generation: BigInt(s.generation), revoked: s.revoked };
    },
  };
}
