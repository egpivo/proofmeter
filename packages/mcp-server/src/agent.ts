import {
  type AuditRecord,
  AuditRecordSchema,
  buildOutcome,
  chainFor,
  DEMO_SERVICE_ID,
  DEMO_SERVICE_LABEL,
  getLogsChunked,
  type MeterSnapshot,
  meterSnapshot,
  type NetworkConfig,
  type OutcomeStage,
  PAY_FUNCTION,
  PAYMENT_HEADERS,
  type PaymentAttempt,
  type PaymentOutcome,
  PaymentRequiredBodySchema,
  type PaymentRequirement,
  policyVaultAbi,
  requiresLegacyTx,
  revertErrorName,
  safeMessage,
  serviceRegistryAbi,
  type TelemetrySink,
  type TransactionState,
  verifyPayment,
  ZERO_ATTESTATION,
} from "@proofmeter/shared";
import {
  type AbiEvent,
  type Address,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type PublicClient,
  sha256,
  TransactionReceiptNotFoundError,
  toBytes,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import type { AuditStore } from "./audit-store.js";
import { type JournalRow, PaymentJournal } from "./journal.js";
import type { SessionSigner } from "./signer.js";

export interface AgentOptions {
  cfg: NetworkConfig;
  publicClient: PublicClient;
  signer: SessionSigner;
  /** Runtime label recorded in telemetry, e.g. "claude" or "codex". */
  runtime: string;
  /** Base URL of the Provider API, e.g. http://127.0.0.1:8402 */
  providerUrl: string;
  audits: AuditStore;
  telemetry?: TelemetrySink;
  fetchImpl?: typeof fetch;
  /** Retries of the provider claim while the payment is not yet confirmed. */
  claimRetries?: number;
  /** Durable payment journal; defaults to a table in the AuditStore's database. */
  journal?: PaymentJournal;
  /** How long a fresh payment waits for its receipt before reporting `pending` (default 60 s). */
  receiptTimeoutMs?: number;
}

export interface PayResult {
  resource: unknown;
  audit: AuditRecord;
  agentVerification: { status: string; failedChecks: string[]; contentSha256Matches: boolean };
  outcome: PaymentOutcome;
  /** True when this result came from reconciling an earlier, ambiguous payment (no new payment). */
  recovered: boolean;
}

const PRE_SIGN: TransactionState[] = ["quoted", "validated", "simulated"];
const CHAIN_UNKNOWN: TransactionState[] = ["signed", "broadcast_unknown", "pending"];
/** Never let a signed raw transaction (or any long hex blob) reach telemetry or tool output. */
const redact = (msg: string) => msg.replace(/0x[0-9a-fA-F]{200,}/g, "0x[redacted]");

/**
 * Fail-closed refusal or unresolved payment with a stable machine-readable reason. `outcome` is the
 * shared envelope; for any state after signing it says `doNotSubmitAnotherPayment: true`.
 */
export class PaymentRefused extends Error {
  readonly requestId: string | undefined;
  readonly txHash: string | undefined;
  readonly transactionState: TransactionState;
  constructor(
    readonly reason: string,
    readonly stage: OutcomeStage,
    detail?: string,
    ctx: { requestId?: string; txHash?: string | null; transactionState?: TransactionState } = {},
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.requestId = ctx.requestId;
    this.txHash = ctx.txHash ?? undefined;
    this.transactionState = ctx.transactionState ?? "not_signed";
  }
  /** Velocity meter (attached only for VelocityCapExceeded, where a retry estimate is meaningful). */
  meter?: MeterSnapshot;
  get outcome(): PaymentOutcome {
    return buildOutcome({
      reasonCode: this.reason,
      stage: this.stage,
      transactionState: this.transactionState,
      ...(this.requestId ? { requestId: this.requestId } : {}),
      ...(this.txHash ? { txHash: this.txHash } : {}),
      message: this.message,
      estimatedRetryAfterSec: this.meter?.estimatedRetryAfterSec ?? null,
    });
  }
}

const KNOWN_LABELS: Record<string, string> = { [DEMO_SERVICE_ID.toLowerCase()]: DEMO_SERVICE_LABEL };
const fmt = (raw: bigint, decimals: number) => {
  const s = raw.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals) || "0"}.${s.slice(-decimals)}`;
};

export class ProofMeterAgent {
  readonly journal: PaymentJournal;
  /** Serializes payments of this runtime: one quote/sign/broadcast at a time (nonce ordering). */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: AgentOptions) {
    this.journal = o.journal ?? new PaymentJournal(o.audits.db);
  }

  get address(): Address {
    return this.o.signer.address;
  }

  /** Latest chain timestamp observed during the current payment attempt (for telemetry ordering). */
  private chainTs: number | undefined;

  private record(a: Omit<PaymentAttempt, "ts" | "source" | "runtime" | "session">) {
    this.o.telemetry?.record({
      ts: Math.floor(Date.now() / 1000),
      ...(this.chainTs !== undefined ? { chainTs: this.chainTs } : {}),
      source: "mcp-server",
      runtime: this.o.runtime,
      session: this.o.signer.address,
      ...a,
    });
  }

  // ------------------------------------------------------------------ list_services
  async listServices() {
    const { cfg, publicClient } = this.o;
    const head = await publicClient.getBlockNumber();
    const ev = getAbiItem({ abi: serviceRegistryAbi, name: "ServiceRegistered" }) as AbiEvent;
    const logs = await getLogsChunked(publicClient, cfg.registry, [ev], {
      fromBlock: cfg.deploymentBlock,
      toBlock: head,
    });
    const ids = [...new Set(logs.map((l) => (l.topics[1] as Hex).toLowerCase() as Hex))];
    const out = [];
    for (const id of ids) {
      const [provider, payee, price, version, active] = await publicClient.readContract({
        address: cfg.registry,
        abi: serviceRegistryAbi,
        functionName: "getService",
        args: [id],
      });
      if (!active) continue;
      out.push({
        serviceId: id,
        label: KNOWN_LABELS[id] ?? null,
        provider,
        payee,
        priceRaw: price.toString(),
        price: `${fmt(price, cfg.tokenDecimals)} tUSD8`,
        version: Number(version),
      });
    }
    return { chainId: cfg.chainId, registry: cfg.registry, services: out };
  }

  // ------------------------------------------------------------------ get_budget
  async getBudget(forAmountRaw?: bigint) {
    const { cfg, publicClient } = this.o;
    const v = { address: cfg.vault, abi: policyVaultAbi } as const;
    const [balance, ownerCap, ownerSpent, acc, baseCap, halfLife, session, block] = await Promise.all([
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [cfg.vault],
      }),
      publicClient.readContract({ ...v, functionName: "ownerCap" }),
      publicClient.readContract({ ...v, functionName: "ownerSpent" }),
      publicClient.readContract({ ...v, functionName: "currentAccumulator" }),
      publicClient.readContract({ ...v, functionName: "baseVelocityCap" }),
      publicClient.readContract({ ...v, functionName: "halfLife" }),
      publicClient.readContract({ ...v, functionName: "getSession", args: [this.address] }),
      publicClient.getBlock(),
    ]);
    const d = cfg.tokenDecimals;
    const remaining = ownerCap > ownerSpent ? ownerCap - ownerSpent : 0n;
    const accRaw = acc / 10n ** 18n;
    return {
      chainId: cfg.chainId,
      vault: cfg.vault,
      unit: `raw token units (${d} decimals)`,
      vaultBalanceRaw: balance.toString(),
      ownerCapRaw: ownerCap.toString(),
      ownerSpentRaw: ownerSpent.toString(),
      ownerRemainingRaw: remaining.toString(),
      accumulatorRaw: accRaw.toString(),
      accumulatorUD60x18: acc.toString(),
      velocity: {
        tier0CapRaw: baseCap.toString(),
        halfLifeSeconds: Number(halfLife),
        headroomRaw: (baseCap > accRaw ? baseCap - accRaw : 0n).toString(),
      },
      session: {
        address: this.address,
        runtime: this.o.runtime,
        generation: session.generation.toString(),
        perTxCapRaw: session.perTxCap.toString(),
        sessionCapRaw: session.sessionCap.toString(),
        sessionSpentRaw: session.spent.toString(),
        expiry: Number(session.expiry),
        expired: session.generation > 0n && BigInt(block.timestamp) >= BigInt(session.expiry),
        revoked: session.revoked,
        exists: session.generation > 0n,
      },
      meter: meterSnapshot({
        accumulatorUD60x18: acc,
        velocityCapRaw: baseCap,
        halfLifeSec: Number(halfLife),
        sessionCapRaw: session.sessionCap,
        sessionSpentRaw: session.spent,
        ownerCapRaw: ownerCap,
        ownerSpentRaw: ownerSpent,
        forAmountRaw: forAmountRaw ?? session.perTxCap,
      }),
      readAtBlock: block.number?.toString() ?? null,
    };
  }

  // ------------------------------------------------------------------ pay_and_call
  async payAndCall(resourcePath: string, maxAmountRaw?: bigint): Promise<PayResult> {
    const run = this.lock.then(() => this.payAndCallExclusive(resourcePath, maxAmountRaw));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async payAndCallExclusive(resourcePath: string, maxAmountRaw?: bigint): Promise<PayResult> {
    const ctx: { amount?: bigint; requestId?: string; signed?: boolean; stage?: OutcomeStage } = {};
    this.chainTs = undefined;
    try {
      // Never quote again while an earlier payment of this session is unresolved: reconcile it first.
      const resumed = await this.resumeUnresolved(resourcePath);
      if (resumed) return resumed;
      return await this.payAndCallInner(resourcePath, maxAmountRaw, ctx);
    } catch (e) {
      if (e instanceof PaymentRefused) {
        if (e.reason === "VelocityCapExceeded" && ctx.amount !== undefined) {
          try {
            e.meter = (await this.getBudget(ctx.amount)).meter;
          } catch {
            // meter is best-effort; the refusal itself stands
          }
        }
        throw e;
      }
      // Unexpected error. After signing it is never "failed": report the journal row as unresolved.
      if (ctx.requestId && ctx.signed) {
        const row = this.journal.get(ctx.requestId);
        if (row) throw this.unresolvedError(row);
      }
      if (ctx.requestId)
        this.journal.transition(ctx.requestId, PRE_SIGN, "rejected", { reason: "rpc_unavailable" });
      throw new PaymentRefused(
        ctx.requestId ? "rpc_unavailable" : "provider_unavailable",
        ctx.stage ?? "preflight",
        redact(safeMessage(e)),
        { ...(ctx.requestId ? { requestId: ctx.requestId } : {}), transactionState: "not_signed" },
      );
    }
  }

  /**
   * Reconciles every unresolved payment of this session (startup / before any new quote). Never signs
   * or broadcasts. Returns the journal rows' states afterwards.
   */
  async reconcilePending(): Promise<
    Array<{ requestId: string; state: TransactionState; txHash: string | null }>
  > {
    const run = this.lock.then(async () => {
      await this.resumeUnresolved(undefined).catch(() => undefined);
      return this.journal
        .unresolved(this.address)
        .map((r) => ({ requestId: r.requestId, state: r.state, txHash: r.txHash }));
    });
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async payAndCallInner(
    resourcePath: string,
    maxAmountRaw: bigint | undefined,
    ctx: { amount?: bigint; requestId?: string; signed?: boolean; stage?: OutcomeStage },
  ): Promise<PayResult> {
    const { cfg, publicClient, signer } = this.o;
    const f = this.o.fetchImpl ?? fetch;
    if (!resourcePath.startsWith("/")) throw new PaymentRefused("invalid_resource", "preflight");
    const url = new URL(resourcePath, this.o.providerUrl).toString();

    // 1-2. request the resource and expect HTTP 402
    const first = await f(url);
    if (first.status !== 402)
      throw new PaymentRefused("expected_http_402", "preflight", `got ${first.status}`);
    const parsed = PaymentRequiredBodySchema.safeParse(await first.json());
    if (!parsed.success) throw new PaymentRefused("malformed_payment_requirement", "preflight");
    const req = parsed.data.requirement;
    const amount = BigInt(req.amountRaw);
    ctx.amount = amount;
    const base = { serviceId: req.serviceId, requestId: req.requestId, amountRaw: req.amountRaw };
    const refuse = (reason: string, stage: PaymentAttempt["stage"], detail?: string): never => {
      this.record({ stage, outcome: "blocked", reason, ...base, ...(detail ? { detail } : {}) });
      this.journal.transition(req.requestId, PRE_SIGN, "rejected", { reason });
      throw new PaymentRefused(reason, stage, detail, {
        requestId: req.requestId,
        transactionState: "not_signed",
      });
    };
    // journal the intent before anything else (quote binding: requestId, resource, terms)
    try {
      this.journal.insertQuoted({
        requestId: req.requestId,
        session: signer.address,
        runtime: this.o.runtime,
        resource: resourcePath,
        providerUrl: this.o.providerUrl,
        chainId: cfg.chainId,
        vault: cfg.vault,
        serviceId: req.serviceId,
        serviceVersion: req.serviceVersion,
        amountRaw: req.amountRaw,
        payee: req.payee,
      });
    } catch {
      throw new PaymentRefused("DuplicateRequestId", "preflight", "provider re-issued a known requestId", {
        requestId: req.requestId,
      });
    }
    ctx.requestId = req.requestId;

    // 3. validate the requirement against our own configuration (never trust the provider)
    this.validateRequirement(req, refuse);
    if (maxAmountRaw !== undefined && amount > maxAmountRaw) refuse("amount_above_caller_limit", "preflight");
    this.journal.transition(req.requestId, ["quoted"], "validated");
    const rpcChain = await publicClient.getChainId();
    if (rpcChain !== cfg.chainId) refuse("wrong_chain", "preflight", `rpc ${rpcChain}`);
    try {
      signer.assertChainAllowed(cfg.chainId);
    } catch (e) {
      refuse("signing_not_allowed", "preflight", safeMessage(e));
    }

    // 4. registry, session and allowlist
    const [, payee, price, version, active] = await publicClient.readContract({
      address: cfg.registry,
      abi: serviceRegistryAbi,
      functionName: "getService",
      args: [req.serviceId as Hex],
    });
    if (!active) refuse("ServiceUnavailable", "preflight");
    if (price !== amount) refuse("PriceMismatch", "preflight", `registry ${price}`);
    if (Number(version) !== req.serviceVersion) refuse("ServiceVersionMismatch", "preflight");
    if (!isAddressEqual(payee, req.payee as Address)) refuse("payee_mismatch", "preflight");

    const v = { address: cfg.vault, abi: policyVaultAbi } as const;
    const [s, allowed, ownerCap, ownerSpent, balance, used, block] = await Promise.all([
      publicClient.readContract({ ...v, functionName: "getSession", args: [signer.address] }),
      publicClient.readContract({
        ...v,
        functionName: "isServiceAllowed",
        args: [signer.address, req.serviceId as Hex],
      }),
      publicClient.readContract({ ...v, functionName: "ownerCap" }),
      publicClient.readContract({ ...v, functionName: "ownerSpent" }),
      publicClient.readContract({
        address: cfg.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [cfg.vault],
      }),
      publicClient.readContract({
        ...v,
        functionName: "isRequestIdUsed",
        args: [req.requestId as Hex],
      }),
      publicClient.getBlock(),
    ]);
    this.chainTs = Number(block.timestamp);
    if (s.generation === 0n) refuse("InvalidSession", "preflight");
    if (s.revoked) refuse("SessionRevoked", "preflight");
    if (BigInt(block.timestamp) >= BigInt(s.expiry)) refuse("SessionExpired", "preflight");
    if (!allowed) refuse("ServiceNotAllowed", "preflight");
    if (amount > s.perTxCap) refuse("PerTxCapExceeded", "preflight");
    if (s.spent + amount > s.sessionCap) refuse("SessionCapExceeded", "preflight");
    if (ownerSpent + amount > ownerCap) refuse("OwnerCapExceeded", "preflight");
    if (used) refuse("DuplicateRequestId", "preflight");
    if (balance < amount) refuse("InsufficientVaultBalance", "preflight");

    // 5. simulate the exact payment (catches velocity and anything else the vault enforces)
    const args = [
      req.serviceId as Hex,
      req.requestId as Hex,
      amount,
      req.serviceVersion,
      ZERO_ATTESTATION,
      "0x",
    ] as const;
    let gas: bigint;
    try {
      await publicClient.simulateContract({
        ...v,
        functionName: "pay",
        args,
        account: signer.account,
      });
      gas = await publicClient.estimateContractGas({
        ...v,
        functionName: "pay",
        args,
        account: signer.account,
      });
    } catch (e) {
      return refuse(revertErrorName(e) ?? "simulation_failed", "simulation", safeMessage(e));
    }

    this.journal.transition(req.requestId, ["validated"], "simulated");

    // 6. sign locally, derive the hash from the signed bytes, persist it BEFORE broadcasting
    ctx.stage = "signing";
    const wallet = createWalletClient({
      account: signer.account,
      chain: chainFor(cfg),
      transport: http(cfg.rpcUrl, { retryCount: 0 }),
    });
    const data = encodeFunctionData({ ...v, functionName: "pay", args });
    const gasLimit = (gas * 12n) / 10n;
    let raw: Hex;
    let nonce: number;
    let feePerGas: bigint;
    try {
      nonce = await publicClient.getTransactionCount({ address: signer.address, blockTag: "pending" });
      const fees = requiresLegacyTx(cfg.chainId)
        ? { type: "legacy" as const, gasPrice: await publicClient.getGasPrice() }
        : await publicClient.estimateFeesPerGas().then((x) => ({
            type: "eip1559" as const,
            maxFeePerGas: x.maxFeePerGas,
            maxPriorityFeePerGas: x.maxPriorityFeePerGas,
          }));
      feePerGas = fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
      raw = await wallet.signTransaction({
        account: signer.account,
        chain: chainFor(cfg),
        to: cfg.vault,
        data,
        value: 0n,
        gas: gasLimit,
        nonce,
        ...fees,
      } as never);
    } catch (e) {
      return refuse("signing_not_allowed", "signing", redact(safeMessage(e)));
    }
    const txHash = keccak256(raw);
    ctx.signed = true;
    if (
      !this.journal.transition(req.requestId, ["simulated"], "signed", {
        txHash,
        nonce,
        gas: gasLimit.toString(),
        feePerGas: feePerGas.toString(),
        calldataHash: keccak256(data),
        signBlock: block.number.toString(),
      })
    )
      // could not persist: never broadcast an unjournaled payment
      throw new PaymentRefused("journal_unavailable", "signing", undefined, {
        requestId: req.requestId,
        transactionState: "not_signed",
      });

    // 7. broadcast. A lost acknowledgement is NOT a failure: the outcome is unknown until reconciled.
    ctx.stage = "broadcast";
    try {
      const returned = await wallet.sendRawTransaction({ serializedTransaction: raw });
      if (returned.toLowerCase() !== txHash.toLowerCase()) {
        this.journal.transition(req.requestId, ["signed"], "reconciliation_required", {
          reason: "rpc_returned_different_hash",
        });
        throw this.unresolvedError(this.journal.get(req.requestId) as JournalRow);
      }
      this.journal.transition(req.requestId, ["signed"], "pending");
    } catch (e) {
      if (e instanceof PaymentRefused) throw e;
      this.journal.transition(req.requestId, ["signed"], "broadcast_unknown", {
        reason: "broadcast_unknown",
      });
      this.record({
        stage: "broadcast",
        outcome: "pending",
        reason: "broadcast_unknown",
        detail: redact(safeMessage(e)),
        txHash,
        ...base,
      });
      throw this.unresolvedError(this.journal.get(req.requestId) as JournalRow);
    }

    // 8-10. confirm, verify, claim: the same state machine reconciliation uses
    ctx.stage = "confirmation";
    const out = await this.advance(req.requestId, this.o.receiptTimeoutMs ?? 60_000);
    if (out) return { ...out, recovered: false };
    throw this.unresolvedError(this.journal.get(req.requestId) as JournalRow);
  }

  // ------------------------------------------------------------------ reconciliation
  /** Reconciles unresolved rows; returns a delivery for `resourcePath` if one completes now. */
  private async resumeUnresolved(resourcePath: string | undefined): Promise<PayResult | undefined> {
    const j = this.journal;
    for (const r of j.abandonedPreSign(this.address))
      j.transition(r.requestId, PRE_SIGN, "rejected", { reason: "abandoned_before_signing" });
    let delivered: PayResult | undefined;
    for (const row of j.unresolved(this.address)) {
      try {
        const out = await this.advance(row.requestId, 0);
        if (out && row.resource === resourcePath) delivered ??= { ...out, recovered: true };
      } catch (e) {
        if (!(e instanceof PaymentRefused)) {
          // RPC/provider unavailable during reconciliation: the row simply stays unresolved
          this.record({
            stage: "reconciliation",
            outcome: "pending",
            reason: "reconciliation_unavailable",
            detail: redact(safeMessage(e)),
            requestId: row.requestId,
            ...(row.txHash ? { txHash: row.txHash } : {}),
          });
        }
      }
    }
    if (delivered) return delivered;
    const still = j.unresolved(this.address);
    if (still.length === 0) return undefined;
    const same = resourcePath !== undefined ? still.find((r) => r.resource === resourcePath) : undefined;
    const row = same ?? (still[0] as JournalRow);
    throw this.unresolvedError(
      row,
      same || resourcePath === undefined ? undefined : "unresolved_payment_exists",
    );
  }

  private unresolvedError(row: JournalRow, reasonOverride?: string): PaymentRefused {
    const stage: OutcomeStage =
      row.state === "reconciliation_required"
        ? "reconciliation"
        : row.state === "broadcast_unknown" || row.state === "signed"
          ? "broadcast"
          : row.state === "pending"
            ? "confirmation"
            : "provider";
    const reason =
      reasonOverride ??
      row.reason?.split(":")[0] ??
      (row.state === "reconciliation_required" ? "reconciliation_required" : "payment_pending");
    return new PaymentRefused(
      reason,
      stage,
      row.state === "reconciliation_required"
        ? `held for reconciliation${row.reason ? ` (${row.reason})` : ""}; do not submit another payment`
        : "payment outcome not final; do not submit another payment",
      { requestId: row.requestId, txHash: row.txHash, transactionState: row.state },
    );
  }

  /** Drives one journal row forward until it is delivered, terminal, or cannot progress now. */
  private async advance(
    requestId: string,
    waitMs: number,
  ): Promise<Omit<PayResult, "recovered"> | undefined> {
    for (let i = 0; i < 8; i++) {
      const row = this.journal.get(requestId);
      if (!row) return undefined;
      const before = row.state;
      if (CHAIN_UNKNOWN.includes(row.state)) await this.reconcileChain(row, waitMs);
      else if (row.state === "confirmed") await this.verifyOwn(row);
      else if (row.state === "rpc_verified") return this.claim(row);
      else return undefined;
      if (this.journal.get(requestId)?.state === before) return undefined; // no progress possible now
    }
    return undefined;
  }

  /**
   * Determines what happened to a signed transaction using only chain evidence: the precomputed
   * hash, PolicyVault.isRequestIdUsed, the indexed Receipt log, and the sender's nonce.
   * Rule for "definitively not accepted": the sender's mined nonce has moved past ours, our hash has
   * no receipt, and the requestId is still unused (re-checked after reading the nonce). Otherwise the
   * row stays pending. A missing response is never treated as failure.
   */
  private async reconcileChain(row: JournalRow, waitMs: number): Promise<void> {
    const { publicClient, cfg } = this.o;
    const hash = row.txHash as Hex;
    const receipt = async () => {
      try {
        return waitMs > 0
          ? await publicClient.waitForTransactionReceipt({ hash, timeout: waitMs, pollingInterval: 250 })
          : await publicClient.getTransactionReceipt({ hash });
      } catch (e) {
        if (
          e instanceof TransactionReceiptNotFoundError ||
          e instanceof WaitForTransactionReceiptTimeoutError
        )
          return null;
        throw e;
      }
    };
    const used = () =>
      publicClient.readContract({
        address: cfg.vault,
        abi: policyVaultAbi,
        functionName: "isRequestIdUsed",
        args: [row.requestId as Hex],
      });

    const r1 = await receipt();
    if (r1) return this.applyReceipt(row, r1);
    if (await used()) {
      const ev = getAbiItem({ abi: policyVaultAbi, name: "Receipt" }) as AbiEvent;
      const logs = await getLogsChunked(publicClient, cfg.vault, [ev], {
        fromBlock: BigInt(row.signBlock ?? cfg.deploymentBlock.toString()),
        toBlock: await publicClient.getBlockNumber({ cacheTime: 0 }),
      });
      const matching = logs.filter((l) => (l.topics[3] ?? "").toLowerCase() === row.requestId.toLowerCase());
      const ours = matching.find((l) => (l.transactionHash ?? "").toLowerCase() === hash.toLowerCase());
      if (ours) {
        const r2 = await publicClient.getTransactionReceipt({ hash });
        return this.applyReceipt(row, r2);
      }
      this.journal.transition(row.requestId, CHAIN_UNKNOWN, "reconciliation_required", {
        reason: matching.length > 0 ? "request_id_used_by_other_tx" : "request_id_used_receipt_not_found",
      });
      return;
    }
    if (row.nonce !== null) {
      const mined = await publicClient.getTransactionCount({ address: this.address, blockTag: "latest" });
      if (mined > row.nonce) {
        const r3 = await receipt();
        if (r3) return this.applyReceipt(row, r3);
        if (await used()) return; // landed between reads; next pass resolves it
        this.journal.transition(row.requestId, CHAIN_UNKNOWN, "rejected", {
          reason: "nonce_consumed_without_payment",
        });
        return;
      }
    }
    // in the mempool, dropped, or the RPC is lagging: stay unresolved
    if (row.state === "pending" && waitMs > 0)
      this.journal.transition(row.requestId, ["pending"], "pending", { reason: "confirmation_timeout" });
  }

  private applyReceipt(
    row: JournalRow,
    rcpt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>,
  ): Promise<void> {
    const base = { serviceId: row.serviceId, requestId: row.requestId, amountRaw: row.amountRaw };
    if (rcpt.status !== "success") {
      this.journal.transition(row.requestId, CHAIN_UNKNOWN, "reverted", { reason: "tx_reverted" });
      this.record({
        stage: "broadcast",
        outcome: "failed",
        reason: "tx_reverted",
        txHash: rcpt.transactionHash,
        ...base,
      });
      return Promise.resolve();
    }
    return this.o.publicClient.getBlock({ blockNumber: rcpt.blockNumber }).then((b) => {
      this.chainTs = Number(b.timestamp);
      if (this.journal.transition(row.requestId, CHAIN_UNKNOWN, "confirmed", { reason: null }))
        this.record({ stage: "broadcast", outcome: "success", txHash: rcpt.transactionHash, ...base });
    });
  }

  private expectation(row: JournalRow) {
    return {
      requestId: row.requestId as Hex,
      serviceId: row.serviceId as Hex,
      amountRaw: BigInt(row.amountRaw),
      serviceVersion: row.serviceVersion,
      payee: row.payee as Address,
    };
  }

  /** Agent-side check of the confirmed transaction against the journaled quote binding. */
  private async verifyOwn(row: JournalRow): Promise<void> {
    const v = await verifyPayment(this.o.publicClient, this.o.cfg, this.expectation(row), row.txHash as Hex);
    if (v.status === "pending") return;
    const failed = v.checks.filter((c) => !c.ok).map((c) => c.id);
    const sessionOk = v.receipt !== undefined && isAddressEqual(v.receipt.session, this.address);
    if (v.status === "verified" && sessionOk) {
      this.journal.transition(row.requestId, ["confirmed"], "rpc_verified");
      return;
    }
    this.journal.transition(row.requestId, ["confirmed"], "reconciliation_required", {
      reason: `receipt_mismatch:${[...failed, ...(sessionOk ? [] : ["session"])].join(",")}`,
    });
    this.record({
      stage: "reconciliation",
      outcome: "blocked",
      reason: "receipt_mismatch",
      detail: failed.join(","),
      requestId: row.requestId,
      ...(row.txHash ? { txHash: row.txHash } : {}),
    });
  }

  /** Claims the resource with the ORIGINAL requestId and transaction hash; never re-quotes. */
  private async claim(row: JournalRow): Promise<Omit<PayResult, "recovered"> | undefined> {
    const f = this.o.fetchImpl ?? fetch;
    const txHash = row.txHash as Hex;
    const base = { serviceId: row.serviceId, requestId: row.requestId, amountRaw: row.amountRaw };
    const url = new URL(row.resource, row.providerUrl).toString();
    let body: { data: unknown; audit: unknown } | undefined;
    for (let i = 0; i <= (this.o.claimRetries ?? 5); i++) {
      let r: Response;
      try {
        r = await f(url, {
          headers: { [PAYMENT_HEADERS.requestId]: row.requestId, [PAYMENT_HEADERS.txHash]: txHash },
        });
      } catch (e) {
        this.journal.transition(row.requestId, ["rpc_verified"], "rpc_verified", {
          reason: "provider_unavailable",
        });
        this.record({
          stage: "provider",
          outcome: "pending",
          reason: "provider_unavailable",
          detail: safeMessage(e),
          txHash,
          ...base,
        });
        return undefined;
      }
      if (r.status === 200) {
        body = (await r.json()) as { data: unknown; audit: unknown };
        break;
      }
      const err = (await r.json().catch(() => ({}))) as { error?: string };
      if (r.status >= 500 || (r.status === 402 && err.error === "payment_not_confirmed")) {
        if (i < (this.o.claimRetries ?? 5)) {
          await new Promise((res) => setTimeout(res, 500));
          continue;
        }
        const reason = r.status >= 500 ? "provider_unavailable" : "provider_claim_pending";
        this.journal.transition(row.requestId, ["rpc_verified"], "rpc_verified", { reason });
        this.record({ stage: "provider", outcome: "pending", reason, txHash, ...base });
        return undefined;
      }
      // the Provider rejects what the chain shows as a valid payment: hold, never pay again
      this.journal.transition(row.requestId, ["rpc_verified"], "reconciliation_required", {
        reason: `provider_rejected_claim:${err.error ?? `http_${r.status}`}`,
      });
      this.record({
        stage: "provider",
        outcome: "failed",
        reason: err.error ?? `http_${r.status}`,
        txHash,
        ...base,
      });
      return undefined;
    }
    if (!body) return undefined;

    // independently re-verify the provider's audit before trusting it
    let audit: AuditRecord;
    try {
      audit = AuditRecordSchema.parse(body.audit);
    } catch {
      this.journal.transition(row.requestId, ["rpc_verified"], "reconciliation_required", {
        reason: "audit_mismatch:schema",
      });
      return undefined;
    }
    const mine = await verifyPayment(this.o.publicClient, this.o.cfg, this.expectation(row), txHash);
    const hashOk = audit.deliveryMetadata.contentSha256 === sha256(toBytes(JSON.stringify(body.data)));
    const auditMatches =
      audit.transactionHash.toLowerCase() === txHash.toLowerCase() &&
      audit.requestId.toLowerCase() === row.requestId.toLowerCase() &&
      isAddressEqual(audit.session as Address, this.address);
    if (mine.status !== "verified" || !auditMatches) {
      this.journal.transition(row.requestId, ["rpc_verified"], "reconciliation_required", {
        reason: "audit_mismatch",
      });
      this.record({ stage: "provider", outcome: "failed", reason: "audit_mismatch", txHash, ...base });
      return undefined;
    }
    this.o.audits.put(audit);
    this.journal.transition(row.requestId, ["rpc_verified"], "delivered", { reason: null });
    this.record({ stage: "provider", outcome: "success", txHash, ...base });
    return {
      resource: body.data,
      audit,
      agentVerification: {
        status: mine.status,
        failedChecks: mine.checks.filter((c) => !c.ok).map((c) => c.id),
        contentSha256Matches: hashOk,
      },
      outcome: buildOutcome({
        reasonCode: "delivered",
        stage: "provider",
        transactionState: "delivered",
        requestId: row.requestId,
        txHash,
      }),
    };
  }

  private validateRequirement(
    req: PaymentRequirement,
    refuse: (reason: string, stage: PaymentAttempt["stage"], detail?: string) => never,
  ) {
    const { cfg } = this.o;
    const same = (a: string, b: string) => isAddressEqual(a as Address, b as Address);
    if (req.chainId !== cfg.chainId) refuse("wrong_chain", "preflight", `requirement ${req.chainId}`);
    if (!same(req.vault, cfg.vault) || !same(req.method.contract, cfg.vault))
      refuse("wrong_vault", "preflight");
    if (!same(req.token.address, cfg.token) || req.token.decimals !== cfg.tokenDecimals)
      refuse("wrong_token", "preflight");
    if (req.method.function !== PAY_FUNCTION) refuse("unsupported_method", "preflight");
    const a = req.method.args;
    if (
      a.serviceId.toLowerCase() !== req.serviceId.toLowerCase() ||
      a.requestId.toLowerCase() !== req.requestId.toLowerCase() ||
      a.expectedPrice !== req.amountRaw ||
      a.expectedServiceVersion !== req.serviceVersion
    )
      refuse("inconsistent_requirement", "preflight");
  }

  // ------------------------------------------------------------------ get_receipts
  async getReceipts(limit = 20) {
    const { cfg, publicClient } = this.o;
    const audits = this.o.audits.listForSession(this.address, limit);
    const out: Array<{ verification: string; failedChecks: string[]; audit: AuditRecord }> = [];
    for (const a of audits) {
      const v = await verifyPayment(
        publicClient,
        cfg,
        {
          requestId: a.requestId as Hex,
          serviceId: a.serviceId as Hex,
          amountRaw: BigInt(a.amountRaw),
          serviceVersion: a.serviceVersion,
          payee: a.payee as Address,
        },
        a.transactionHash as Hex,
      );
      out.push({
        verification: v.status,
        failedChecks: v.checks.filter((c) => !c.ok).map((c) => c.id),
        audit: a,
      });
    }
    return { session: this.address, count: out.length, receipts: out };
  }
}
