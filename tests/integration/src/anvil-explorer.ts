import {
  ExplorerError,
  type ExplorerErrorKind,
  type ExplorerLog,
  type SettlementExplorer,
} from "@proofmeter/shared";
import { erc20Abi, type Hex, type PublicClient, parseEventLogs } from "viem";

/**
 * TEST ONLY. An explorer index derived from a local Anvil node, with switchable failure modes, used to drive
 * the Provider's H5 gate end to end. The Blockscout HTTP adapter itself is covered by unit tests.
 */
export type ExplorerMode = "agree" | ExplorerErrorKind | "tamper_amount";
export class AnvilExplorer implements SettlementExplorer {
  readonly origin = "https://explorer.anvil.test";
  readonly adapter = "anvil-index";
  mode: ExplorerMode = "agree";
  constructor(private readonly c: PublicClient) {}
  private gate() {
    if (this.mode !== "agree" && this.mode !== "tamper_amount") throw new ExplorerError(this.mode, this.mode);
  }
  async transaction(hash: Hex) {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    return {
      hash,
      status: r.status === "success" ? ("ok" as const) : ("error" as const),
      result: r.status === "success" ? "success" : "Reverted",
      blockNumber: r.blockNumber,
      from: r.from,
      to: r.to,
    };
  }
  async logs(hash: Hex): Promise<ExplorerLog[]> {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    return r.logs.map((l) => {
      let data = l.data;
      // tamper: the Receipt's amount word (word 2) reads 1 higher on the explorer
      if (this.mode === "tamper_amount" && l.topics.length === 4) {
        const w = data.slice(2 + 128, 2 + 192);
        const bumped = (BigInt(`0x${w}`) + 1n).toString(16).padStart(64, "0");
        data = `0x${data.slice(2, 2 + 128)}${bumped}${data.slice(2 + 192)}` as Hex;
      }
      return {
        address: l.address,
        logIndex: l.logIndex,
        topics: l.topics as Hex[],
        data,
        blockNumber: l.blockNumber,
        blockHash: l.blockHash,
        txHash: l.transactionHash,
      };
    });
  }
  async tokenTransfers(hash: Hex) {
    this.gate();
    const r = await this.c.getTransactionReceipt({ hash });
    return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: r.logs }).map((t) => ({
      token: t.address,
      from: t.args.from,
      to: t.args.to,
      valueRaw: t.args.value,
      logIndex: t.logIndex,
      blockNumber: t.blockNumber,
      blockHash: t.blockHash,
      txHash: t.transactionHash,
    }));
  }
  async block(n: bigint) {
    this.gate();
    const b = await this.c.getBlock({ blockNumber: n });
    return { number: b.number, hash: b.hash };
  }
}
