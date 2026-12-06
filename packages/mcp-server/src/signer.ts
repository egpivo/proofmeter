import { AEVUM_CHAIN_ID } from "@proofmeter/shared";
import type { Account, Address, JsonRpcAccount } from "viem";
import { toAccount } from "viem/accounts";

/**
 * A session signer can sign PolicyVault.pay for exactly one session key. It never exposes key
 * material: callers only ever see `address`. Each runtime (Claude, Codex) gets its own signer.
 */
export interface SessionSigner {
  readonly kind: "injected-account" | "anvil-unlocked" | "keystore" | "hosted" | "readonly";
  readonly address: Address;
  /** viem account used for signing; may be a JSON-RPC account (no local key). */
  readonly account: Account | JsonRpcAccount;
  /** Throws unless this signer may sign on `chainId`. */
  assertChainAllowed(chainId: number): void;
}

export class LiveSigningDisabledError extends Error {
  constructor(chainId: number) {
    super(
      `live signing on chain ${chainId} is disabled; it is only available through the keystore session signer with PROOFMETER_ENABLE_LIVE_SIGNING=44005`,
    );
  }
}

function refuseLive(chainId: number) {
  if (chainId === AEVUM_CHAIN_ID) throw new LiveSigningDisabledError(chainId);
}

/**
 * Wraps a viem Account created in-process (e.g. an ephemeral Anvil test account). The key lives only
 * in the caller's memory. Refuses Aevum: live signing stays disabled by default.
 */
export function injectedAccountSigner(account: Account): SessionSigner {
  return {
    kind: "injected-account",
    address: account.address,
    account,
    assertChainAllowed: refuseLive,
  };
}

/**
 * Uses anvil's unlocked dev accounts via eth_sendTransaction: no key material in this process at all.
 * Only valid on a local anvil chain (31337).
 */
export function anvilUnlockedSigner(address: Address): SessionSigner {
  return {
    kind: "anvil-unlocked",
    address,
    account: { address, type: "json-rpc" },
    assertChainAllowed(chainId: number) {
      if (chainId !== 31337)
        throw new Error(`anvil-unlocked signer only works on chain 31337, not ${chainId}`);
    },
  };
}

/**
 * Plugin ordinary mode: identify a session for reads (`get_budget`) but never sign or broadcast
 * on any chain. Used only when PROOFMETER_SIGNER=readonly (set by the plugin launcher).
 */
export function readOnlyPluginSigner(address: Address): SessionSigner {
  const deny = async (): Promise<never> => {
    throw new Error("plugin read-only signer cannot sign or broadcast");
  };
  return {
    kind: "readonly",
    address,
    account: toAccount({
      address,
      signMessage: deny,
      signTypedData: deny,
      signTransaction: deny,
    }),
    assertChainAllowed() {
      throw new Error("plugin read-only mode cannot sign on any chain");
    },
  };
}
