import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventIndexer, type EventIndexerOptions } from "@proofmeter/ops-indexer";
import type { NetworkConfig } from "@proofmeter/shared";
import { assertPrivateDbFiles, SQLITE_SIDECARS } from "@proofmeter/shared/node";
import { type Address, getAddress, type PublicClient } from "viem";

/**
 * One EventIndexer database per registered vault: `<dir>/<vault-address>.sqlite` (checksummed address).
 * Each indexer is bound to exactly one vault (the checkpoint stores chain id + vault, and EventIndexer
 * refuses a database of another vault) and starts at that vault's own deployment block. Remote mode keeps
 * the ported correctness fixes: rollback journal, reorg rewind with orphan removal, exact generation
 * totals, inter-chunk checkpoint check and transient-RPC classification.
 */
export class VaultIndexers {
  private readonly byVault = new Map<Address, EventIndexer>();

  constructor(
    private readonly o: {
      dir: string;
      cfg: NetworkConfig;
      client: PublicClient;
      /** Remote-mode options (journal "delete" and reorgRewind are always applied). */
      indexer?: Omit<EventIndexerOptions, "journalMode" | "reorgRewind">;
    },
  ) {
    if (!existsSync(o.dir)) mkdirSync(o.dir, { recursive: true, mode: 0o750 });
  }

  pathFor(vault: Address): string {
    return join(this.o.dir, `${getAddress(vault)}.sqlite`);
  }

  cfgFor(vault: Address, deployBlock: bigint): NetworkConfig {
    return { ...this.o.cfg, vault: getAddress(vault), deploymentBlock: deployBlock };
  }

  /** The indexer of exactly this vault (created on first use). */
  get(vault: Address, deployBlock: bigint): EventIndexer {
    const v = getAddress(vault);
    let idx = this.byVault.get(v);
    if (!idx) {
      const p = this.pathFor(v);
      assertPrivateDbFiles(p); // F1: refuse an existing over-permissive index database or sidecar
      const fresh = !existsSync(p);
      idx = new EventIndexer(this.cfgFor(v, deployBlock), this.o.client, p, {
        ...this.o.indexer,
        journalMode: "delete",
        reorgRewind: true,
      });
      if (fresh) chmodSync(p, 0o640);
      this.byVault.set(v, idx);
    }
    return idx;
  }

  /**
   * T5/I3: drop a vault's index (open handle and database files) after its deployment identity changed.
   * The next get() rebuilds it from the re-verified deployment block; reorg handling is unchanged.
   */
  reset(vault: Address): void {
    const v = getAddress(vault);
    this.byVault.get(v)?.close();
    this.byVault.delete(v);
    const p = this.pathFor(v);
    for (const suffix of SQLITE_SIDECARS) rmSync(`${p}${suffix}`, { force: true });
  }

  /** The open indexer of this vault, if any (identity changes when reset). */
  peek(vault: Address): EventIndexer | undefined {
    return this.byVault.get(getAddress(vault));
  }

  /** One sync pass over every given vault; a failure in one vault never affects another. */
  async syncAll(
    vaults: Array<{ vaultAddress: Address; deployBlock: bigint }>,
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const v of vaults) {
      try {
        const r = await this.get(v.vaultAddress, v.deployBlock).sync();
        out[v.vaultAddress] = r ? `indexed ${r.from}-${r.to}` : "up to date";
      } catch (e) {
        out[v.vaultAddress] = `error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;
      }
    }
    return out;
  }

  closeAll(): void {
    for (const i of this.byVault.values()) i.close();
    this.byVault.clear();
  }
}
