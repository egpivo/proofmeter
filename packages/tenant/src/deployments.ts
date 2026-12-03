import type { Address, PublicClient } from "viem";
import { getAddress } from "viem";
import type { VaultIndexers } from "./indexers.js";
import type { TenantRegistry } from "./registry.js";
import { type ExpectationFor, type FinalityPolicy, reverifyDeployment } from "./vault-verify.js";

/**
 * T5 deployment guard of the tenant service. Every registered vault is re-verified against the canonical
 * chain once per process before its index is synced:
 *  - consistent              -> synced (a missing block hash from an older row is backfilled);
 *  - same tx, another block  -> the registry is updated and the vault's index is dropped and rebuilt (I3);
 *  - missing / inconsistent  -> the vault is SUSPENDED in the registry: /ops refuses it and the Provider's
 *                               registry reader no longer treats it as registered (fail closed). Suspended
 *                               vaults are re-checked every pass and restored only when they verify again;
 *  - RPC could not answer    -> nothing is changed; the vault is simply not synced until it verifies.
 */
export class DeploymentGuard {
  private readonly verified = new Set<Address>();

  constructor(
    private readonly o: {
      registry: TenantRegistry;
      indexers: VaultIndexers;
      client: PublicClient;
      chainId: number;
      expectationFor: ExpectationFor;
      finality?: FinalityPolicy;
      /** Called after a vault's index was reset (e.g. to drop a cached ops API). */
      onReset?: (vault: Address) => void;
    },
  ) {}

  /** A vault verified by registration in this process (verifyVaultDeployment already ran). */
  markVerified(vault: Address): void {
    this.verified.add(getAddress(vault));
  }

  isVerified(vault: Address): boolean {
    return this.verified.has(getAddress(vault));
  }

  /** One re-verification pass over unverified and suspended vaults; returns a status per vault. */
  async reconcile(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const v of this.o.registry.allVaults({ includeSuspended: true })) {
      const a = v.vaultAddress;
      if (this.verified.has(a) && v.suspendedAt === null) continue;
      let r: Awaited<ReturnType<typeof reverifyDeployment>>;
      try {
        r = await reverifyDeployment(this.o.client, {
          chainId: this.o.chainId,
          vault: v,
          owner: v.ownerAddress,
          expectationFor: this.o.expectationFor,
          finality: this.o.finality,
        });
      } catch (e) {
        out[a] = `unverified: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;
        continue;
      }
      if (r.kind === "invalid") {
        this.verified.delete(a);
        this.o.registry.suspendVault(a, r.reason);
        out[a] = `suspended: ${r.reason}`;
        continue;
      }
      if (r.kind === "moved") {
        this.o.registry.updateDeployment(a, r.deployBlock, r.deployBlockHash);
        this.o.indexers.reset(a);
        this.o.onReset?.(a);
        out[a] = `rebuilt: deployment now at block ${r.deployBlock}`;
      } else {
        if (v.deployBlockHash === null) this.o.registry.updateDeployment(a, r.deployBlock, r.deployBlockHash);
        out[a] = "verified";
      }
      if (v.suspendedAt !== null) this.o.registry.clearSuspension(a);
      this.verified.add(a);
    }
    return out;
  }

  /** Vaults that may be synced now: registered, not suspended, verified in this process. */
  syncable(): Array<{ vaultAddress: Address; deployBlock: bigint }> {
    return this.o.registry.allVaults().filter((v) => this.verified.has(v.vaultAddress));
  }
}
