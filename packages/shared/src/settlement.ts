import { type Address, decodeEventLog, erc20Abi, type Hex, isAddressEqual } from "viem";
import { policyVaultAbi } from "./abi.generated.js";
import type { NetworkConfig } from "./config.js";
import {
  EXPLORER_TEMPORARY_KINDS,
  ExplorerError,
  type ExplorerLog,
  type SettlementExplorer,
} from "./explorer.js";
import type { VerificationResult } from "./verify.js";

/**
 * H5: cross-verify RPC-verified settlement evidence against an independent explorer index.
 *
 * - agree:    the explorer shows the same transaction, block (number AND hash), logs, Receipt and Transfer.
 * - pending:  the explorer has not (fully) indexed it yet, or is temporarily unavailable. Never a payment
 *             failure; the caller must keep the original requestId/txHash and ask again later.
 * - disagree: confirmed mismatch, malformed explorer evidence, or a configuration/protocol error. Fails
 *             closed: no delivery, hold for reconciliation, never re-pay.
 *
 * Agreement means two read paths (the configured RPC and the explorer's index) report the same data. It is
 * corroboration, not consensus or finality, and the explorer's chain identity is not independently verified
 * (its API exposes no chain id; its page configuration is not chain evidence).
 */
export type ExplorerOutcome = "agree" | "pending" | "disagree";

export interface ExplorerVerdict {
  outcome: ExplorerOutcome;
  /** Stable reason code: "explorer_agrees", "explorer_not_indexed", "explorer_mismatch", ... */
  reason: string;
  /** For disagree: every mismatching field. */
  mismatches: string[];
  detail?: string;
  origin: string;
  adapter: string;
  checkedAt: string;
  blockNumber?: string;
  blockHash?: string;
}

/** Fields compared on agreement, recorded in the audit for provenance. */
export const EXPLORER_COMPARED_FIELDS = [
  "transaction.hash",
  "transaction.status",
  "transaction.from",
  "transaction.to",
  "transaction.blockNumber",
  "block.hash",
  // raw evidence: every explorer log equals the RPC receipt log with the same index
  "logs.count",
  "logs.index",
  "logs.emitter",
  "logs.topics",
  "logs.data",
  "logs.blockNumber",
  "logs.blockHash",
  "logs.transactionHash",
  // decoded semantics (local ABI)
  "receipt.emitter",
  "receipt.logIndex",
  "receipt.owner",
  "receipt.session",
  "receipt.serviceId",
  "receipt.requestId",
  "receipt.payee",
  "receipt.amount",
  "receipt.serviceVersion",
  "receipt.appliedTier",
  "receipt.dataWatermark",
  "receipt.sessionGeneration",
  "receipt.timestamp",
  "transfer.emitter",
  "transfer.logIndex",
  "transfer.from",
  "transfer.to",
  "transfer.value",
  "tokenTransfers.match",
] as const;

const lc = (s: string) => s.toLowerCase();
const same = (a: Address | null | undefined, b: Address | null | undefined) =>
  !!a && !!b && isAddressEqual(a, b);

export async function crossVerifyWithExplorer(
  explorer: SettlementExplorer,
  cfg: Pick<NetworkConfig, "vault" | "token">,
  rpc: VerificationResult,
): Promise<ExplorerVerdict> {
  const base = { origin: explorer.origin, adapter: explorer.adapter, checkedAt: new Date().toISOString() };
  const out = (
    outcome: ExplorerOutcome,
    reason: string,
    mismatches: string[] = [],
    detail?: string,
  ): ExplorerVerdict => ({
    ...base,
    outcome,
    reason,
    mismatches,
    ...(detail ? { detail } : {}),
    ...(rpc.blockNumber !== undefined ? { blockNumber: rpc.blockNumber.toString() } : {}),
    ...(rpc.blockHash ? { blockHash: rpc.blockHash } : {}),
  });

  const { receipt: r, transfer: t } = rpc;
  if (
    rpc.status !== "verified" ||
    !r ||
    !t ||
    rpc.blockNumber === undefined ||
    !rpc.blockHash ||
    !rpc.txSender ||
    !rpc.txTo ||
    rpc.logCount === undefined ||
    !rpc.logs ||
    rpc.logs.length !== rpc.logCount
  )
    return out("disagree", "rpc_evidence_incomplete"); // programming/configuration error: fail closed

  try {
    const tx = await explorer.transaction(rpc.txHash);
    if (tx.blockNumber === null || tx.status === null) return out("pending", "explorer_tx_unconfirmed");
    const m: string[] = [];
    if (lc(tx.hash) !== lc(rpc.txHash)) m.push("transaction.hash");
    if (tx.status !== "ok" || tx.result !== "success") m.push("transaction.status");
    if (!same(tx.from, rpc.txSender)) m.push("transaction.from");
    if (!same(tx.to, rpc.txTo)) m.push("transaction.to");
    if (tx.blockNumber !== rpc.blockNumber) m.push("transaction.blockNumber");
    if (m.length) return out("disagree", "explorer_mismatch", m);

    const block = await explorer.block(rpc.blockNumber);
    if (block.number !== rpc.blockNumber || lc(block.hash) !== lc(rpc.blockHash))
      return out("disagree", "explorer_block_identity_mismatch", ["block.hash"]);

    const logs = await explorer.logs(rpc.txHash);
    if (logs.length < rpc.logCount) return out("pending", "explorer_logs_incomplete");
    if (logs.length > rpc.logCount) return out("disagree", "explorer_mismatch", ["logs.count"]);
    const byIndex = new Map<number, ExplorerLog>();
    for (const l of logs) {
      if (byIndex.has(l.logIndex)) return out("disagree", "explorer_malformed", ["logs.duplicateIndex"]);
      byIndex.set(l.logIndex, l);
    }
    // Raw evidence, by log index, against the normalized RPC receipt logs. Collected (not returned early) so
    // the decoded semantic checks below still report which fields differ.
    for (const want of rpc.logs ?? []) {
      const got = byIndex.get(want.logIndex);
      if (!got) {
        m.push("logs.index");
        continue;
      }
      if (lc(got.address) !== lc(want.address)) m.push("logs.emitter");
      if (
        got.topics.length !== want.topics.length ||
        got.topics.some((x, i) => lc(x) !== lc(want.topics[i] as string))
      )
        m.push("logs.topics");
      if (lc(got.data) !== lc(want.data)) m.push("logs.data");
      if (got.blockNumber !== want.blockNumber || got.blockNumber !== rpc.blockNumber)
        m.push("logs.blockNumber");
      if (lc(got.blockHash) !== lc(want.blockHash) || lc(got.blockHash) !== lc(rpc.blockHash))
        m.push("logs.blockHash");
      if (lc(got.txHash) !== lc(want.txHash) || lc(got.txHash) !== lc(rpc.txHash))
        m.push("logs.transactionHash");
    }

    // Receipt: exactly one log from the vault whose topic0 decodes as Receipt with the LOCAL ABI.
    const receipts = logs.filter((l) => same(l.address, cfg.vault) && decodes(l, "Receipt"));
    const forged = logs.filter((l) => !same(l.address, cfg.vault) && decodes(l, "Receipt"));
    if (receipts.length !== 1 || forged.length > 0)
      return out("disagree", "explorer_mismatch", [
        ...new Set(m),
        `receipt.count(${receipts.length}+${forged.length})`,
      ]);
    const rl = receipts[0] as ExplorerLog;
    if (rl.logIndex !== r.logIndex) m.push("receipt.logIndex");
    const ra = decodeEventLog({
      abi: policyVaultAbi,
      eventName: "Receipt",
      topics: rl.topics as [Hex, ...Hex[]],
      data: rl.data,
      strict: true,
    }).args;
    if (!same(ra.owner, r.owner)) m.push("receipt.owner");
    if (!same(ra.session, r.session)) m.push("receipt.session");
    if (lc(ra.serviceId) !== lc(r.serviceId)) m.push("receipt.serviceId");
    if (lc(ra.requestId) !== lc(r.requestId)) m.push("receipt.requestId");
    if (!same(ra.payee, r.payee)) m.push("receipt.payee");
    if (ra.amount !== r.amountRaw) m.push("receipt.amount");
    if (Number(ra.serviceVersion) !== r.serviceVersion) m.push("receipt.serviceVersion");
    if (Number(ra.appliedTier) !== r.appliedTier) m.push("receipt.appliedTier");
    if (lc(ra.dataWatermark) !== lc(r.dataWatermark)) m.push("receipt.dataWatermark");
    if (ra.sessionGeneration !== r.sessionGeneration) m.push("receipt.sessionGeneration");
    if (ra.timestamp !== r.timestamp) m.push("receipt.timestamp");

    // Transfer: the log at the RPC transfer's index, from the token, decoding to the same values.
    const tl = logs.find((l) => l.logIndex === t.logIndex);
    if (!tl) m.push("transfer.logIndex");
    else {
      if (!same(tl.address, t.token) || !same(tl.address, cfg.token)) m.push("transfer.emitter");
      if (!decodes(tl, "Transfer", erc20Abi)) m.push("transfer.decode");
      else {
        const ta = decodeEventLog({
          abi: erc20Abi,
          eventName: "Transfer",
          topics: tl.topics as [Hex, ...Hex[]],
          data: tl.data,
          strict: true,
        }).args;
        if (!same(ta.from, t.from)) m.push("transfer.from");
        if (!same(ta.to, t.to)) m.push("transfer.to");
        if (ta.value !== t.valueRaw) m.push("transfer.value");
      }
    }
    if (m.length) return out("disagree", "explorer_mismatch", [...new Set(m)]);

    // The explorer's own token-transfer index must contain the same transfer (indexed separately).
    const rpcBlockHash = rpc.blockHash;
    const tts = await explorer.tokenTransfers(rpc.txHash);
    if (tts.length === 0) return out("pending", "explorer_token_transfers_not_indexed");
    const match = tts.filter(
      (x) =>
        x.logIndex === t.logIndex &&
        same(x.token, t.token) &&
        same(x.from, t.from) &&
        same(x.to, t.to) &&
        x.valueRaw === t.valueRaw &&
        lc(x.blockHash) === lc(rpcBlockHash) &&
        x.blockNumber === rpc.blockNumber &&
        lc(x.txHash) === lc(rpc.txHash),
    );
    if (match.length !== 1) return out("disagree", "explorer_mismatch", ["tokenTransfers.match"]);
    return out("agree", "explorer_agrees");
  } catch (e) {
    if (e instanceof ExplorerError)
      return EXPLORER_TEMPORARY_KINDS.has(e.kind)
        ? out(
            "pending",
            e.kind === "not_found" ? "explorer_not_indexed" : `explorer_${e.kind}`,
            [],
            e.message,
          )
        : out("disagree", `explorer_${e.kind}`, [], e.message);
    // a decode failure of a log that passed the topic0 filter, or any unexpected error: fail closed
    return out("disagree", "explorer_malformed", [], e instanceof Error ? e.name : "error");
  }
}

function decodes(l: ExplorerLog, eventName: string, abi: readonly unknown[] = policyVaultAbi): boolean {
  if (l.topics.length === 0) return false;
  try {
    decodeEventLog({
      abi: abi as never,
      eventName: eventName as never,
      topics: l.topics as [Hex, ...Hex[]],
      data: l.data,
      strict: true,
    });
    return true;
  } catch {
    return false;
  }
}
