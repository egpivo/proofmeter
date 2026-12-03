import { type Address, type Chain, defineChain, type Hex, isAddressEqual, keccak256, toBytes } from "viem";

/** Everything a component needs to talk to one ProofMeter deployment. */
export interface NetworkConfig {
  name: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl?: string;
  vault: Address;
  registry: Address;
  token: Address;
  tokenDecimals: number;
  deploymentBlock: bigint;
}

export const AEVUM_CHAIN_ID = 44005;

/** Frozen QDay Aevum Testnet deployment (see deployments/aevum-testnet.json). */
export const AEVUM_TESTNET: NetworkConfig = {
  name: "QDay Aevum Testnet",
  chainId: AEVUM_CHAIN_ID,
  rpcUrl: "https://rpc-test.qday.info",
  explorerUrl: "https://explorer-test.qday.info",
  vault: "0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0",
  registry: "0x30a000e602a501AF028249F928a43C5ecBE04EB7",
  token: "0x456569838f1d43009A91ebA4263147Afd7233483",
  tokenDecimals: 6,
  deploymentBlock: 3900780n,
};

/**
 * On Aevum (the only chain with real funds) a NetworkConfig must name the pinned tUSD8, ServiceRegistry and
 * token decimals. H2 already pins the vault's on-chain immutables per signature, but quote validation,
 * preflight and payment verification read cfg.token / cfg.registry: a wrong-but-consistent config on both
 * sides could pay correctly and still fail delivery (paid-but-undelivered). Other chain ids are local test
 * chains (live signing is only ever enabled for 44005). Throws on any mismatch; startup must refuse.
 */
export function assertPinnedAevumConfig(cfg: NetworkConfig): void {
  if (cfg.chainId !== AEVUM_CHAIN_ID) return;
  const bad: string[] = [];
  if (!isAddressEqual(cfg.token, AEVUM_TESTNET.token)) bad.push("token");
  if (!isAddressEqual(cfg.registry, AEVUM_TESTNET.registry)) bad.push("registry");
  if (cfg.tokenDecimals !== AEVUM_TESTNET.tokenDecimals) bad.push("tokenDecimals");
  if (bad.length)
    throw new Error(
      `network config for chain ${AEVUM_CHAIN_ID} does not match the pinned deployment: ${bad.join(", ")}`,
    );
}

export function chainFor(cfg: Pick<NetworkConfig, "chainId" | "name" | "rpcUrl" | "explorerUrl">): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.name,
    nativeCurrency:
      cfg.chainId === AEVUM_CHAIN_ID
        ? { name: "tQDAY", symbol: "tQDAY", decimals: 18 }
        : { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    ...(cfg.explorerUrl ? { blockExplorers: { default: { name: "Explorer", url: cfg.explorerUrl } } } : {}),
  });
}

/** QDay's starter kit sends legacy (type 0) transactions on Aevum. */
export function requiresLegacyTx(chainId: number): boolean {
  return chainId === AEVUM_CHAIN_ID;
}

export function serviceIdFor(label: string): Hex {
  return keccak256(toBytes(label));
}

export const DEMO_SERVICE_LABEL = "proofmeter.demo.market-data.v1";
export const DEMO_SERVICE_ID = serviceIdFor(DEMO_SERVICE_LABEL);

export function explorerTxUrl(cfg: Pick<NetworkConfig, "explorerUrl">, txHash: Hex): string | undefined {
  return cfg.explorerUrl ? `${cfg.explorerUrl.replace(/\/$/, "")}/tx/${txHash}` : undefined;
}
