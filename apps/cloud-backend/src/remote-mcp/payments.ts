/**
 * Option B: hosted Claude session payments for the remote MCP. One ProofMeterAgent per ACTIVE hosted
 * session, with the existing payment machinery unchanged: the per-session payment journal and lease
 * (idempotency, recovery, no second payment while one is unresolved), simulation before signing, the
 * server approval check (optional; off unless the backend enables it), a persistent per-session signature fuse,
 * and a hosted session signer that signs only tier-0 PolicyVault.pay for that session within the signer
 * policy, re-checking the H2 live boundary before every Aevum signature. The PolicyVault stays the final
 * authority over caps, expiry, revocation, allowlist and velocity.
 *
 * Keys: the session's sealed key is read from the registry only while the session is active in the
 * registry, and decrypted only for the (chain, vault, session) it was sealed for. Owner keys never exist here.
 */
import { mkdirSync } from "node:fs";
import {
  AuditStore,
  createLiveSigningBoundary,
  hostedSessionSigner,
  ProofMeterAgent,
  persistentSignatureFuse,
  tenantPolicyVaultExpectation,
} from "@proofmeter/mcp-server";
import { AEVUM_CHAIN_ID, type NetworkConfig, policyVaultAbi } from "@proofmeter/shared";
import type { HostedKeyStore, TenantRegistry } from "@proofmeter/tenant";
import { type Address, getAddress, isAddressEqual, type PublicClient } from "viem";
import { RemoteError } from "./errors.js";

export const PAY_SCOPE = "proofmeter.pay";
/**
 * Hosted (Workers Free) timing: one receipt look-up and one claim per invocation, no waiting or polling. A
 * payment that is not yet confirmed or delivered returns a pending outcome with its original requestId and
 * txHash; recover_payment completes it later from the journal (never quoting, signing or broadcasting).
 * Codex Desktop keeps the agent defaults (60 s receipt wait, 5 claim retries).
 */
export const HOSTED_RECEIPT_TIMEOUT_MS = 0;
export const HOSTED_CLAIM_RETRIES = 0;
export const HOSTED_RUNTIME = "claude-remote";

export interface HostedSignerPolicy {
  /** Signer ceiling per payment (raw token units), on top of the session's on-chain perTxCap. */
  maxAmountRaw: bigint;
  /** Native-fee ceiling per payment (wei). */
  maxFeeWei: bigint;
  /** Must equal 44005 for hosted signing on Aevum; otherwise every Aevum signature is refused. */
  liveSigningEnabledFor?: number;
  /**
   * Persistent signature fuse per hosted session: at most this many signatures for the session, ever,
   * counted in the session's own SQLite journal database (survives Durable Object restarts).
   */
  maxSignatures: number;
}

export interface HostedPaymentsConfig {
  registry: TenantRegistry;
  keys: Pick<HostedKeyStore, "open">;
  client: PublicClient;
  /** Provider origin the agent quotes and claims against (its own tenant-aware Provider). */
  providerUrl: string;
  /** Transport to the Provider; the Durable Object dispatches in-process instead of a self-fetch. */
  fetchImpl: typeof fetch;
  policy: HostedSignerPolicy;
  /** Virtual directory for per-session journals (one SQLite database per hosted session). */
  dbDir: string;
  /** Per-invocation outbound request budget (Workers): signing needs `reserveForSigning` left. */
  requestBudget?: { remaining(): number; readonly reserveForSigning: number };
  /** Fresh, uncached RPC for the H2 boundary (Aevum only). */
  boundaryRpc?: { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
}

export interface HostedPaymentPort {
  payAndCall(resource: string, maxAmountRaw?: bigint): Promise<unknown>;
  recoverPayment(requestId: string, txHash: string): Promise<unknown>;
}

export interface HostedSessionRef {
  vault: Address;
  owner: Address;
  session: Address;
  cfg: NetworkConfig;
}

/** Hosted agents, created lazily per active hosted session and dropped once the session is inactive. */
export function createHostedPayments(c: HostedPaymentsConfig) {
  mkdirSync(c.dbDir, { recursive: true, mode: 0o700 }); // a no-op on Workers (virtual SQLite files)
  const agents = new Map<string, { vault: Address; agent: Promise<ProofMeterAgent> }>();

  async function build(ref: HostedSessionRef): Promise<ProofMeterAgent> {
    const sealed = c.registry.hostedKeyFor(ref.vault, ref.session);
    if (!sealed) throw new RemoteError(403, "hosted_key_unavailable");
    // the vault's on-chain owner is never a signer; the registry Owner must be that owner
    const onChainOwner = await c.client.readContract({
      address: ref.vault,
      abi: policyVaultAbi,
      functionName: "owner",
    });
    if (!isAddressEqual(onChainOwner, ref.owner)) throw new RemoteError(503, "deployment_unverified");
    let liveBoundary: ReturnType<typeof createLiveSigningBoundary> | undefined;
    if (ref.cfg.chainId === AEVUM_CHAIN_ID) {
      if (!c.boundaryRpc) throw new RemoteError(503, "temporarily_unavailable", "no boundary rpc");
      liveBoundary = createLiveSigningBoundary({
        rpc: c.boundaryRpc,
        expectedSigner: ref.session,
        expectation: tenantPolicyVaultExpectation({ vault: ref.vault, owner: ref.owner }),
      });
    }
    const pk = await c.keys.open(sealed, {
      chainId: ref.cfg.chainId,
      vault: ref.vault,
      session: ref.session,
    });
    const signer = hostedSessionSigner(pk, {
      expectedAddress: ref.session,
      forbiddenAddresses: [ref.owner, ref.vault],
      policy: {
        chainId: ref.cfg.chainId,
        vault: ref.vault,
        maxAmountRaw: c.policy.maxAmountRaw,
        maxFeeWei: c.policy.maxFeeWei,
        ...(c.policy.liveSigningEnabledFor !== undefined
          ? { liveSigningEnabledFor: c.policy.liveSigningEnabledFor }
          : {}),
      },
      ...(liveBoundary ? { liveBoundary } : {}),
    });
    const audits = new AuditStore(`${c.dbDir}/${getAddress(ref.session)}.sqlite`);
    return new ProofMeterAgent({
      cfg: ref.cfg,
      publicClient: c.client,
      signer,
      runtime: HOSTED_RUNTIME,
      providerUrl: c.providerUrl,
      capability: "plugin_session",
      audits,
      fetchImpl: c.fetchImpl,
      // same server-side approval contract as the plugin: autonomous unless the backend enables approval
      checkServerApproval: true,
      signatureFuse: persistentSignatureFuse(audits.db, ref.session, c.policy.maxSignatures),
      receiptTimeoutMs: HOSTED_RECEIPT_TIMEOUT_MS,
      claimRetries: HOSTED_CLAIM_RETRIES,
      ...(c.requestBudget ? { requestBudget: c.requestBudget } : {}),
    });
  }

  /** The hosted agent of exactly this active hosted session (re-checked against the registry every call). */
  function agentFor(ref: HostedSessionRef): Promise<HostedPaymentPort> {
    const key = getAddress(ref.session);
    // drop agents of sessions that are no longer active hosted sessions (revoked, replaced)
    for (const [s, e] of agents) if (!c.registry.hostedKeyFor(e.vault, s as Address)) agents.delete(s);
    if (!c.registry.hostedKeyFor(ref.vault, ref.session))
      return Promise.reject(new RemoteError(403, "hosted_key_unavailable"));
    let e = agents.get(key);
    if (!e || !isAddressEqual(e.vault, ref.vault)) {
      e = { vault: getAddress(ref.vault), agent: build(ref) };
      agents.set(key, e);
      e.agent.catch(() => agents.delete(key));
    }
    return e.agent;
  }

  return { agentFor, size: () => agents.size };
}
export type HostedPayments = ReturnType<typeof createHostedPayments>;
