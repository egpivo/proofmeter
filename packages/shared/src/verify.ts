import {
  type Address,
  erc20Abi,
  type Hex,
  isAddressEqual,
  type PublicClient,
  parseEventLogs,
  TransactionReceiptNotFoundError,
} from "viem";
import { policyVaultAbi } from "./abi.generated.js";
import type { NetworkConfig } from "./config.js";

export type CheckId =
  | "tx_confirmed_success"
  | "chain_id"
  | "tx_to_vault"
  | "receipt_from_vault"
  | "request_id"
  | "service_id"
  | "amount"
  | "service_version"
  | "session_is_sender"
  | "payee"
  | "token_transfer"
  | "request_id_unclaimed";

export interface Check {
  id: CheckId;
  ok: boolean;
  detail: string;
}

export interface PaymentExpectation {
  requestId: Hex;
  serviceId: Hex;
  amountRaw: bigint;
  serviceVersion: number;
  payee: Address;
}

export interface DecodedReceipt {
  owner: Address;
  session: Address;
  serviceId: Hex;
  requestId: Hex;
  payee: Address;
  amountRaw: bigint;
  serviceVersion: number;
  appliedTier: number;
  dataWatermark: Hex;
  sessionGeneration: bigint;
  timestamp: bigint;
  logIndex: number;
}

export interface MatchedTransfer {
  token: Address;
  from: Address;
  to: Address;
  valueRaw: bigint;
  logIndex: number;
}

/** A receipt log in canonical form (lowercase hex), kept so H5 can compare raw evidence by log index. */
export interface RawLog {
  address: Address;
  logIndex: number;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  txHash: Hex;
}

export type VerificationStatus = "verified" | "rejected" | "pending";

export interface VerificationResult {
  status: VerificationStatus;
  txHash: Hex;
  checks: Check[];
  blockNumber?: bigint;
  /** Block hash of the receipt (canonical at read time); H5 compares it with the explorer and rechecks it. */
  blockHash?: Hex;
  txSender?: Address;
  /** `to` of the transaction receipt. */
  txTo?: Address;
  /** Number of logs in the receipt; H5 requires the explorer to index exactly these. */
  logCount?: number;
  /** Every receipt log, normalized; H5 compares the explorer's raw logs against these by index. */
  logs?: RawLog[];
  receipt?: DecodedReceipt;
  transfer?: MatchedTransfer;
}

const eq = (a: Address, b: Address) => isAddressEqual(a, b);

/**
 * Independently verifies that `txHash` is a successful PolicyVault payment matching `exp`.
 * Never trusts the caller: everything is read from the chain. Check 12 (request id not already
 * claimed by another quote/resource) needs provider state and is added by the caller.
 */
export async function verifyPayment(
  client: PublicClient,
  cfg: NetworkConfig,
  exp: PaymentExpectation,
  txHash: Hex,
  opts: { minConfirmations?: number } = {},
): Promise<VerificationResult> {
  const checks: Check[] = [];
  const add = (id: CheckId, ok: boolean, detail: string) => checks.push({ id, ok, detail });
  const reject = (): VerificationResult => ({ status: "rejected", txHash, checks });

  const chainId = await client.getChainId();
  add("chain_id", chainId === cfg.chainId, `rpc chainId ${chainId}, expected ${cfg.chainId}`);
  if (chainId !== cfg.chainId) return reject();

  let rcpt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    rcpt = await client.getTransactionReceipt({ hash: txHash });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) {
      add("tx_confirmed_success", false, "transaction not mined (no receipt)");
      return { status: "pending", txHash, checks };
    }
    throw e;
  }
  const minConf = BigInt(opts.minConfirmations ?? 1);
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const confirmations = head - rcpt.blockNumber + 1n;
  if (rcpt.status !== "success") {
    add("tx_confirmed_success", false, `transaction status ${rcpt.status}`);
    return reject();
  }
  if (confirmations < minConf) {
    add("tx_confirmed_success", false, `${confirmations} confirmations < ${minConf}`);
    return { status: "pending", txHash, checks };
  }
  add("tx_confirmed_success", true, `status success, ${confirmations} confirmation(s)`);

  const tx = await client.getTransaction({ hash: txHash });
  if (tx.chainId !== undefined && tx.chainId !== cfg.chainId) {
    add("chain_id", false, `transaction chainId ${tx.chainId}`);
    return reject();
  }
  const toVault = rcpt.to !== null && eq(rcpt.to, cfg.vault);
  add("tx_to_vault", toVault, `tx.to ${rcpt.to ?? "null"}`);

  const vaultReceipts = parseEventLogs({ abi: policyVaultAbi, eventName: "Receipt", logs: rcpt.logs }).filter(
    (l) => eq(l.address, cfg.vault),
  );
  const forgedElsewhere = parseEventLogs({
    abi: policyVaultAbi,
    eventName: "Receipt",
    logs: rcpt.logs,
  }).length;
  add(
    "receipt_from_vault",
    vaultReceipts.length === 1,
    `${vaultReceipts.length} Receipt event(s) from the vault (${forgedElsewhere} with the Receipt signature in total)`,
  );
  const r = vaultReceipts[0];
  if (!toVault || !r || vaultReceipts.length !== 1) return reject();

  const a = r.args;
  const receipt: DecodedReceipt = {
    owner: a.owner,
    session: a.session,
    serviceId: a.serviceId,
    requestId: a.requestId,
    payee: a.payee,
    amountRaw: a.amount,
    serviceVersion: Number(a.serviceVersion),
    appliedTier: Number(a.appliedTier),
    dataWatermark: a.dataWatermark,
    sessionGeneration: a.sessionGeneration,
    timestamp: a.timestamp,
    logIndex: r.logIndex,
  };
  add(
    "request_id",
    receipt.requestId.toLowerCase() === exp.requestId.toLowerCase(),
    `receipt ${receipt.requestId}`,
  );
  add(
    "service_id",
    receipt.serviceId.toLowerCase() === exp.serviceId.toLowerCase(),
    `receipt ${receipt.serviceId}`,
  );
  add(
    "amount",
    receipt.amountRaw === exp.amountRaw,
    `receipt ${receipt.amountRaw}, expected ${exp.amountRaw}`,
  );
  add(
    "service_version",
    receipt.serviceVersion === exp.serviceVersion,
    `receipt v${receipt.serviceVersion}, expected v${exp.serviceVersion}`,
  );
  add(
    "session_is_sender",
    eq(receipt.session, rcpt.from),
    `session ${receipt.session}, tx.from ${rcpt.from}`,
  );
  add("payee", eq(receipt.payee, exp.payee), `receipt payee ${receipt.payee}`);

  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: rcpt.logs }).filter(
    (l) =>
      eq(l.address, cfg.token) &&
      eq(l.args.from, cfg.vault) &&
      eq(l.args.to, exp.payee) &&
      l.args.value === exp.amountRaw,
  );
  const t = transfers[0];
  add(
    "token_transfer",
    transfers.length === 1,
    `${transfers.length} matching token Transfer(vault -> payee, ${exp.amountRaw}) log(s)`,
  );
  const transfer: MatchedTransfer | undefined = t
    ? { token: t.address, from: t.args.from, to: t.args.to, valueRaw: t.args.value, logIndex: t.logIndex }
    : undefined;

  const ok = checks.every((c) => c.ok);
  return {
    status: ok ? "verified" : "rejected",
    txHash,
    checks,
    blockNumber: rcpt.blockNumber,
    blockHash: rcpt.blockHash,
    txSender: rcpt.from,
    ...(rcpt.to ? { txTo: rcpt.to } : {}),
    logCount: rcpt.logs.length,
    logs: rcpt.logs.map((l) => ({
      address: l.address.toLowerCase() as Address,
      logIndex: l.logIndex,
      topics: l.topics.map((t) => t.toLowerCase() as Hex),
      data: l.data.toLowerCase() as Hex,
      blockNumber: l.blockNumber,
      blockHash: l.blockHash.toLowerCase() as Hex,
      txHash: l.transactionHash.toLowerCase() as Hex,
    })),
    receipt,
    ...(transfer ? { transfer } : {}),
  };
}
