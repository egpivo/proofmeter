import { randomUUID } from "node:crypto";
import {
  type AuditRecord,
  AuditRecordSchema,
  buildOutcome,
  chainFor,
  DEMO_SERVICE_ID,
  DEMO_SERVICE_LABEL,
  type DisagreementSink,
  getLogsChunked,
  IntentViewSchema,
  intentHash,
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
  quoteHash,
  RETRYABLE_REASONS,
  requiresLegacyTx,
  revertErrorName,
  safeMessage,
  safeRecord,
  serviceRegistryAbi,
  sourceIdentity,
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
  isAddress,
  isAddressEqual,
  keccak256,
  type PublicClient,
  sha256,
  TransactionReceiptNotFoundError,
  toBytes,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import { AuditStore } from "./audit-store.js";
import { assertKnownCapability, type ProofmeterCapability, usesPaymentJournal } from "./capability.js";
import { DEFAULT_FINALITY, type FinalityPolicy, finalHead, isFinalCanonical } from "./finality.js";
import { type JournalRow, LeaseLostError, PaymentJournal, UnresolvedExistsError } from "./journal.js";
import type { SignatureFuse } from "./signature-fuse.js";
import type { SessionSigner } from "./signer.js";
import { SigningBoundaryRefusal } from "./signing-boundary.js";

export interface AgentOptions {
  cfg: NetworkConfig;
  publicClient: PublicClient;
  signer: SessionSigner;
  /** Runtime label recorded in telemetry, e.g. "claude" or "codex". */
  runtime: string;
  /** Base URL of the Provider API, e.g. http://127.0.0.1:8402 */
  providerUrl: string;
  /**
   * Execution policy. `plugin_readonly` never opens a writable journal, takes a session lease,
   * or reconciles. `plugin_session` is the bounded Codex Plugin payment capability. Required: there is
   * no default, and an unknown value throws in the constructor.
   */
  capability: ProofmeterCapability;
  /** Canonical MCP_DB path; opened read-only on demand for get_receipts in plugin_readonly. */
  mcpDbPath?: string;
  /** Required for owner_live. Omitted in plugin_readonly (lazy read-only open for receipts). */
  audits?: AuditStore;
  telemetry?: TelemetrySink;
  fetchImpl?: typeof fetch;
  /** Retries of the provider claim while the payment is not yet confirmed. */
  claimRetries?: number;
  /**
   * H6 disagreement ledger (separate database). Material disagreements between the Provider and the Agent's
   * own chain read are appended here, and ambiguous-broadcast recoveries are recorded as recovery evidence.
   * Recording never changes a decision: a hold stays a hold, and nothing here can authorize a payment.
   */
  disagreements?: DisagreementSink;
  /** Durable payment journal; defaults to a table in the AuditStore's database. */
  journal?: PaymentJournal;
  /** How long a fresh payment waits for its receipt before reporting `pending` (default 60 s). */
  receiptTimeoutMs?: number;
  /** Finality required before evidence may release a payment hold (default: `finalized` tag). */
  finality?: FinalityPolicy;
  /** Session payment lease time-to-live; renewed every ttl/3 while held (default 30 s). */
  leaseTtlMs?: number;
  /** How long to wait for another process's lease before refusing with `session_busy` (default 20 s). */
  leaseWaitMs?: number;
  /**
   * Fuse: at most this many payment signatures in this process. Checked after a successful simulation and
   * before signing, so an unexpectedly successful simulation cannot proceed to signing once it is spent.
   */
  maxSignatures?: number;
  /**
   * Persistent per-session fuse (hosted signer): checked and counted right where `maxSignatures` is, but
   * survives restarts. Never a substitute for the on-chain caps.
   */
  signatureFuse?: SignatureFuse;
  /**
   * Hosted runtime with a hard per-invocation outbound request limit (Cloudflare Workers): signing is refused
   * (nothing signed, nothing consumed) unless at least `reserveForSigning` outbound requests remain for
   * preparing, boundary-checking and broadcasting the transaction. Steps after the broadcast that run out of
   * budget leave the payment pending with its original requestId/txHash for recover_payment.
   */
  requestBudget?: { remaining(): number; readonly reserveForSigning: number };
  /**
   * P1: before signing, ask the Provider (GET /v1/approvals/:requestId) whether this payment needs the
   * Owner's approval. The SERVER's configuration decides (off by default: autonomous payment); this
   * process has no switch to skip it. When required, the approval must be consumed on the server first;
   * the plugin recomputes the intent hash from its OWN journaled quote, configuration and session, and
   * consumes only if the server's stored intent matches. Any unclear answer refuses (fail closed).
   * Set in multi-tenant (hosted) mode.
   */
  checkServerApproval?: boolean;
}

export interface PayResult {
  resource: unknown;
  audit: AuditRecord;
  agentVerification: {
    status: string;
    failedChecks: string[];
    /** Integrity and resource binding of the received body only; says nothing about data truthfulness. */
    contentSha256Matches: boolean;
  };
  /** Which audit fields were bound to independent evidence, and which remain Provider assertions. */
  auditBinding?: {
    /** Compared with the agent's own config, journal or chain reads (all matched). */
    independentlyBound: readonly string[];
    /** Provider statements only; never independently verified here. */
    providerAsserted: readonly string[];
  };
  outcome: PaymentOutcome;
  /** True when this result came from reconciling an earlier, ambiguous payment (no new payment). */
  recovered: boolean;
}

const PRE_SIGN: TransactionState[] = ["quoted", "validated", "simulated"];
const CHAIN_UNKNOWN: TransactionState[] = ["signed", "broadcast_unknown", "pending"];
/** States from which an observed successful receipt for our own hash may be applied. */
const RECEIPT_FROM: TransactionState[] = [...CHAIN_UNKNOWN, "reverted"];
type Ctx = {
  amount?: bigint;
  requestId?: string;
  signed?: boolean;
  stage?: OutcomeStage;
  /** Executing a retry of a proven-reverted quote (same requestId). */
  retry?: boolean;
};
type Rcpt = Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
/** Never let a signed raw transaction (or any long hex blob) reach telemetry or tool output. */
const redact = (msg: string) => msg.replace(/0x[0-9a-fA-F]{200,}/g, "0x[redacted]");

/**
 * Resolves a Provider resource path strictly inside the configured Provider origin, or returns
 * undefined. Accepted: one leading "/" followed by printable ASCII without "/" as the second
 * character, backslashes, "%" or "@" (so no protocol-relative `//host`, no `/\\host` that WHATWG URL
 * reads as `//host`, no encoded separators). The resolved URL must keep the Provider's origin and its
 * pathname+search must equal the input exactly (no dot-segment or other normalisation), so the path the
 * caller asked for is byte-for-byte the path requested and journaled.
 */
export function resolveProviderResource(providerUrl: string, resourcePath: unknown): URL | undefined {
  if (typeof resourcePath !== "string" || !/^\/(?!\/)[\x21-\x7e]{0,1024}$/.test(resourcePath))
    return undefined;
  if (/[\\%@]/.test(resourcePath)) return undefined;
  let base: URL;
  let url: URL;
  try {
    base = new URL(providerUrl);
    url = new URL(resourcePath, base);
  } catch {
    return undefined;
  }
  if (url.origin !== base.origin || `${url.pathname}${url.search}` !== resourcePath) return undefined;
  return url;
}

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

const HEX = /^0x[0-9a-fA-F]*$/;
const UINT = /^(0|[1-9][0-9]*)$/;
/** Strict comparisons: no coercion of malformed values; case-insensitive only for hex/addresses. */
const sameHex = (a: unknown, b: string) =>
  typeof a === "string" && HEX.test(a) && a.toLowerCase() === b.toLowerCase();
const sameAddr = (a: unknown, b: string) =>
  typeof a === "string" && isAddress(a, { strict: false }) && isAddressEqual(a as Address, b as Address);
const sameUint = (a: unknown, b: bigint) => typeof a === "string" && UINT.test(a) && a === b.toString();
const INDEPENDENTLY_BOUND = [
  "transactionHash",
  "requestId",
  "session",
  "network.chainId",
  "vault",
  "token",
  "blockNumber",
  "owner",
  "serviceId",
  "payee",
  "amountRaw",
  "serviceVersion",
  "appliedTier",
  "dataWatermark",
  "sessionGeneration",
  "timestamp",
  "matchingTokenTransfer",
  "deliveryMetadata.resource",
  "deliveryMetadata.contentSha256",
] as const;
const PROVIDER_ASSERTED = [
  // Provider-declared schema identifier: the parser accepts only the v1 literal, but nothing
  // independent proves which schema the Provider actually implements.
  "schemaVersion",
  // H5 provenance: the Agent does not query the explorer itself; this is the Provider's statement.
  "settlementEvidence",
  "network.name",
  "verificationChecks",
  "evidence",
  "limitations",
  "deliveryMetadata.recordedBy",
  "deliveryMetadata.quoteIssuedAt",
  "deliveryMetadata.deliveredAt",
  "deliveryMetadata.contentType",
] as const;

const KNOWN_LABELS: Record<string, string> = { [DEMO_SERVICE_ID.toLowerCase()]: DEMO_SERVICE_LABEL };
const fmt = (raw: bigint, decimals: number) => {
  const s = raw.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals) || "0"}.${s.slice(-decimals)}`;
};

export class ProofMeterAgent {
  readonly capability: ProofmeterCapability;
  private readonly journalImpl: PaymentJournal | undefined;
  /** In-process queue; cross-process admission is the session lease in the journal database. */
  private lock: Promise<unknown> = Promise.resolve();
  /** Lease owner identity of this agent instance (not the session key). */
  private readonly owner = randomUUID();
  private leaseLost = false;
  /** Payment signatures attempted by this process (see AgentOptions.maxSignatures). */
  private signatures = 0;

  constructor(private readonly o: AgentOptions) {
    this.capability = assertKnownCapability(o.capability);
    if (!usesPaymentJournal(this.capability)) {
      if (!o.mcpDbPath) throw new Error("plugin_readonly requires mcpDbPath");
      this.journalImpl = undefined;
    } else {
      if (!o.audits) throw new Error("payment-capable mode requires an AuditStore");
      this.journalImpl = o.journal ?? new PaymentJournal(o.audits.db);
    }
  }

  private requireAudits(): AuditStore {
    if (!this.o.audits) throw new Error("payment-capable mode requires an AuditStore");
    return this.o.audits;
  }

  /** Payment journal. Unavailable in plugin_readonly (never opened). */
  get journal(): PaymentJournal {
    if (!this.journalImpl) {
      throw new PaymentRefused("plugin_readonly", "preflight", "plugin has no payment journal", {
        transactionState: "not_signed",
      });
    }
    return this.journalImpl;
  }

  private get finality(): FinalityPolicy {
    return this.o.finality ?? DEFAULT_FINALITY;
  }

  /**
   * Session-level admission: one payment operation (quote/sign/broadcast or reconciliation) per session
   * across every agent instance and process that shares this journal database. The lease is renewed
   * while held; if renewal fails the operation is fenced out (no further quote or signature commits).
   * A process killed while holding it blocks the session only until the lease expires.
   */
  private withSession<T>(fn: () => Promise<T>): Promise<T> {
    if (!usesPaymentJournal(this.capability) || !this.journalImpl) {
      throw new PaymentRefused(
        "plugin_readonly",
        "preflight",
        "plugin cannot acquire a session payment lease",
        { transactionState: "not_signed" },
      );
    }
    const journal = this.journalImpl;
    const run = this.lock.then(async () => {
      const ttl = this.o.leaseTtlMs ?? 30_000;
      const deadline = Date.now() + (this.o.leaseWaitMs ?? 20_000);
      while (!journal.acquireLease(this.address, this.owner, ttl)) {
        if (Date.now() >= deadline)
          throw new PaymentRefused(
            "session_busy",
            "preflight",
            "another process of this session holds the payment lease",
          );
        await new Promise((r) => setTimeout(r, 100));
      }
      this.leaseLost = false;
      const hb = setInterval(
        () => {
          try {
            if (!journal.renewLease(this.address, this.owner, ttl)) this.leaseLost = true;
          } catch {
            this.leaseLost = true;
          }
        },
        Math.max(50, Math.floor(ttl / 3)),
      );
      hb.unref?.();
      try {
        return await fn();
      } finally {
        clearInterval(hb);
        try {
          journal.releaseLease(this.address, this.owner);
        } catch {
          // an unreleased lease simply expires
        }
      }
    });
    this.lock = run.catch(() => undefined);
    return run;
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
    if (!usesPaymentJournal(this.capability)) {
      throw new PaymentRefused("plugin_readonly", "preflight", "ordinary plugin cannot quote or pay", {
        transactionState: "not_signed",
      });
    }
    if (this.o.signer.kind === "readonly") {
      throw new PaymentRefused("signing_not_allowed", "preflight", "ordinary plugin cannot quote or pay", {
        transactionState: "not_signed",
      });
    }
    return this.withSession(() => this.payAndCallExclusive(resourcePath, maxAmountRaw));
  }

  private async payAndCallExclusive(resourcePath: string, maxAmountRaw?: bigint): Promise<PayResult> {
    const ctx: Ctx = {};
    this.chainTs = undefined;
    try {
      // Never quote again while an earlier payment of this session is unresolved: reconcile it first.
      const resumed = await this.resumeUnresolved(resourcePath);
      if (resumed && "retry" in resumed) {
        // proven non-payment of this resource: pay again under the ORIGINAL quote/requestId
        ctx.retry = true;
        ctx.requestId = resumed.retry.requestId;
        ctx.amount = BigInt(resumed.retry.amountRaw);
        if (!this.journal.transition(resumed.retry.requestId, ["retry_ready"], "validated", {}, this.owner))
          throw this.unresolvedError(this.journal.get(resumed.retry.requestId) as JournalRow);
        return await this.executePayment(resumed.retry.requestId, maxAmountRaw, ctx);
      }
      if (resumed) return resumed;
      return await this.payAndCallInner(resourcePath, maxAmountRaw, ctx);
    } catch (e) {
      if (e instanceof UnresolvedExistsError)
        throw this.unresolvedError(
          e.row,
          e.row.resource === resourcePath ? undefined : "unresolved_payment_exists",
        );
      if (e instanceof LeaseLostError) {
        this.releasePreSign(ctx, "session_busy");
        throw new PaymentRefused("session_busy", ctx.stage ?? "preflight", "payment lease lost", {
          ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
          transactionState: "not_signed",
        });
      }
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
      this.releasePreSign(ctx, "rpc_unavailable");
      throw new PaymentRefused(
        ctx.requestId ? "rpc_unavailable" : "provider_unavailable",
        ctx.stage ?? "preflight",
        redact(safeMessage(e)),
        { ...(ctx.requestId ? { requestId: ctx.requestId } : {}), transactionState: "not_signed" },
      );
    }
  }

  /**
   * Closes a pre-sign row after a refusal. A retry of a proven-reverted quote goes back to
   * `retry_ready` on a transient reason (keeping its requestId); otherwise the row is rejected.
   */
  private releasePreSign(ctx: Ctx, reason: string): void {
    if (!ctx.requestId) return;
    // P1: a payment still waiting for the Owner keeps its quote (same requestId) for the next call
    const back = (ctx.retry && RETRYABLE_REASONS.has(reason)) || reason === "approval_required";
    try {
      // Fenced: a process whose lease expired must never touch the row again. On the retry path the
      // new lease holder may already be working on this same requestId.
      this.journal.transition(
        ctx.requestId,
        PRE_SIGN,
        back ? "retry_ready" : "rejected",
        { reason },
        this.owner,
      );
    } catch (e) {
      if (!(e instanceof LeaseLostError)) throw e;
      // lease lost: leave the row to its current owner (or to the next holder's abandoned-row sweep)
    }
  }

  /**
   * Reconciles every unresolved payment of this session (startup / before any new quote). Never signs
   * or broadcasts. Returns the journal rows' states afterwards.
   */
  async reconcilePending(): Promise<
    Array<{ requestId: string; state: TransactionState; txHash: string | null }>
  > {
    if (!usesPaymentJournal(this.capability)) {
      throw new PaymentRefused("plugin_readonly", "preflight", "plugin cannot run startup reconciliation", {
        transactionState: "not_signed",
      });
    }
    return this.withSession(async () => {
      await this.resumeUnresolved(undefined).catch(() => undefined);
      return this.journal
        .unresolved(this.address)
        .map((r) => ({ requestId: r.requestId, state: r.state, txHash: r.txHash }));
    });
  }

  private async payAndCallInner(
    resourcePath: string,
    maxAmountRaw: bigint | undefined,
    ctx: Ctx,
  ): Promise<PayResult> {
    const { cfg, signer } = this.o;
    const f = this.o.fetchImpl ?? fetch;
    const target = resolveProviderResource(this.o.providerUrl, resourcePath);
    if (!target) throw new PaymentRefused("invalid_resource", "preflight");
    const url = target.toString();

    // 1-2. request the resource and expect HTTP 402. Redirects are never followed: a 3xx is not a 402
    // and is refused, so a Provider (or anything in front of it) cannot move us to another origin.
    // Multi-tenant quote binding: the vault comes from this agent's own validated config (cfg.vault) and
    // the session is this signer; neither is ever taken from tool arguments or the model.
    const first = await f(url, {
      redirect: "manual",
      headers: { [PAYMENT_HEADERS.vault]: cfg.vault, [PAYMENT_HEADERS.session]: signer.address },
    });
    if (first.status !== 402)
      throw new PaymentRefused("expected_http_402", "preflight", `got ${first.status}`);
    const parsed = PaymentRequiredBodySchema.safeParse(await first.json());
    if (!parsed.success) throw new PaymentRefused("malformed_payment_requirement", "preflight");
    const req = parsed.data.requirement;
    ctx.amount = BigInt(req.amountRaw);
    // journal the intent before anything else (quote binding: requestId, resource, terms). Fenced: the
    // lease check, the "no unresolved payment" check and the insert are one SQLite transaction.
    try {
      this.journal.insertQuoted(
        {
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
        },
        this.owner,
      );
    } catch (e) {
      if (e instanceof LeaseLostError || e instanceof UnresolvedExistsError) throw e;
      throw new PaymentRefused("DuplicateRequestId", "preflight", "provider re-issued a known requestId", {
        requestId: req.requestId,
      });
    }
    ctx.requestId = req.requestId;

    // 3. validate the requirement against our own configuration (never trust the provider)
    this.validateRequirement(req, (reason, stage, detail) => this.refuse(ctx, reason, stage, detail));
    // Bind the quote to the requested resource before anything is signed. Canonical form: the quoted
    // `resource` resolved against the Provider origin must keep that origin and have exactly the
    // requested pathname+search. The caller's resource is never rewritten to match the quote.
    let quoted: URL | undefined;
    try {
      quoted = new URL(req.resource, target.origin);
    } catch {
      quoted = undefined;
    }
    if (
      !quoted ||
      quoted.origin !== target.origin ||
      `${quoted.pathname}${quoted.search}` !== `${target.pathname}${target.search}`
    )
      this.refuse(ctx, "resource_mismatch", "preflight");
    this.journal.transition(req.requestId, ["quoted"], "validated", {}, this.owner);
    return this.executePayment(req.requestId, maxAmountRaw, ctx);
  }

  private refuse(ctx: Ctx, reason: string, stage: PaymentAttempt["stage"], detail?: string): never {
    const row = ctx.requestId ? this.journal.get(ctx.requestId) : undefined;
    this.record({
      stage,
      outcome: "blocked",
      reason,
      ...(row ? { serviceId: row.serviceId, requestId: row.requestId, amountRaw: row.amountRaw } : {}),
      ...(detail ? { detail } : {}),
    });
    this.releasePreSign(ctx, reason);
    throw new PaymentRefused(reason, stage, detail, {
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      transactionState: "not_signed",
    });
  }

  /**
   * P1 gate. Reads the server-side intent for this requestId and consumes it only if it is approved and its
   * hash equals the one recomputed HERE from the journaled quote, this agent's own config (chain, token,
   * vault) and its own session address. Only `issuedAt` (quote metadata) and `expiresAt` come from the
   * server, and both are inside the recomputed hash. Any failure refuses before signing (fail closed).
   */
  private async consumeOwnerApproval(
    q: JournalRow,
    refuse: (reason: string, stage: PaymentAttempt["stage"], detail?: string) => never,
  ): Promise<void> {
    const { cfg, signer } = this.o;
    const f = this.o.fetchImpl ?? ((i: URL, init?: RequestInit) => fetch(i, init));
    const url = (p: string) => new URL(p, new URL(q.providerUrl).origin);
    let res: Response;
    try {
      res = await f(url(`/v1/approvals/${q.requestId}`), { signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      return refuse("approval_unavailable", "signing", safeMessage(e));
    }
    if (res.status === 404)
      return refuse("approval_mismatch", "signing", "no server-side intent for this quote");
    if (res.status !== 200) return refuse("approval_unavailable", "signing", `approvals HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { approvalRequired?: unknown; intent?: unknown };
    // Server policy: approval not required -> autonomous payment (no intent, no waiting state).
    if (body.approvalRequired === false && body.intent === undefined) return;
    if (body.approvalRequired !== true)
      return refuse("approval_unavailable", "signing", "unclear approval policy from the Provider");
    const parsed = IntentViewSchema.safeParse(body.intent);
    if (!parsed.success) return refuse("approval_unavailable", "signing", "malformed intent");
    const v = parsed.data;
    let expected: Hex;
    try {
      const binding = {
        chainId: cfg.chainId,
        token: cfg.token,
        vault: cfg.vault,
        serviceId: q.serviceId as Hex,
        serviceVersion: q.serviceVersion,
        amountRaw: q.amountRaw,
        payee: q.payee as Address,
        requestId: q.requestId as Hex,
        resource: q.resource,
        issuedAt: v.issuedAt,
      };
      expected = intentHash({
        ...binding,
        session: signer.address,
        quoteHash: quoteHash(binding),
        expiresAt: v.expiresAt,
      });
    } catch (e) {
      return refuse("approval_mismatch", "signing", safeMessage(e));
    }
    if (expected.toLowerCase() !== v.intentHash.toLowerCase())
      return refuse("approval_mismatch", "signing", "server intent does not match this payment");
    if (v.status === "awaiting_approval")
      return refuse("approval_required", "signing", `Owner approval pending for intent ${v.intentId}`);
    if (v.status === "rejected") return refuse("approval_rejected", "signing");
    if (v.status === "expired") return refuse("approval_expired", "signing");
    if (v.status === "consumed") return refuse("approval_already_consumed", "signing");
    // approved: consume it (single use, atomic on the server) with OUR hash
    let c: Response;
    try {
      c = await f(url(`/v1/approvals/${q.requestId}/consume`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intentHash: expected }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      return refuse("approval_unavailable", "signing", safeMessage(e));
    }
    if (c.status === 200) return;
    const code = ((await c.json().catch(() => ({}))) as { error?: { code?: string } | string }).error;
    const k = typeof code === "string" ? code : (code?.code ?? "");
    if (k === "intent_already_consumed") return refuse("approval_already_consumed", "signing");
    if (k === "intent_expired") return refuse("approval_expired", "signing");
    if (k === "intent_rejected") return refuse("approval_rejected", "signing");
    if (c.status >= 500) return refuse("approval_unavailable", "signing", `consume HTTP ${c.status}`);
    return refuse("approval_mismatch", "signing", `consume refused: ${k || c.status}`);
  }

  /**
   * Steps 3-10 for a journaled quote in `validated`: everything is checked against the journaled
   * terms (never re-read from the Provider), so a retry pays exactly the original quote/requestId.
   */
  private async executePayment(
    requestId: string,
    maxAmountRaw: bigint | undefined,
    ctx: Ctx,
  ): Promise<PayResult> {
    const { cfg, publicClient, signer } = this.o;
    const q = this.journal.get(requestId) as JournalRow;
    const amount = BigInt(q.amountRaw);
    ctx.amount = amount;
    ctx.requestId = q.requestId;
    const refuse = (reason: string, stage: PaymentAttempt["stage"], detail?: string): never =>
      this.refuse(ctx, reason, stage, detail);
    const base = { serviceId: q.serviceId, requestId: q.requestId, amountRaw: q.amountRaw };

    if (maxAmountRaw !== undefined && amount > maxAmountRaw) refuse("amount_above_caller_limit", "preflight");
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
      args: [q.serviceId as Hex],
    });
    if (!active) refuse("ServiceUnavailable", "preflight");
    if (price !== amount) refuse("PriceMismatch", "preflight", `registry ${price}`);
    if (Number(version) !== q.serviceVersion) refuse("ServiceVersionMismatch", "preflight");
    if (!isAddressEqual(payee, q.payee as Address)) refuse("payee_mismatch", "preflight");

    const v = { address: cfg.vault, abi: policyVaultAbi } as const;
    const [s, allowed, ownerCap, ownerSpent, used, block] = await Promise.all([
      publicClient.readContract({ ...v, functionName: "getSession", args: [signer.address] }),
      publicClient.readContract({
        ...v,
        functionName: "isServiceAllowed",
        args: [signer.address, q.serviceId as Hex],
      }),
      publicClient.readContract({ ...v, functionName: "ownerCap" }),
      publicClient.readContract({ ...v, functionName: "ownerSpent" }),
      publicClient.readContract({
        ...v,
        functionName: "isRequestIdUsed",
        args: [q.requestId as Hex],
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
    // The vault balance is deliberately not pre-checked here: PolicyVault.pay checks velocity before the
    // vault balance, so the read-only simulation below is the authority for which rule rejects first.
    // An insufficient balance still refuses at stage "simulation", before any signing.

    // 5. simulate the exact payment (catches velocity, vault balance and anything else the vault enforces)
    const args = [
      q.serviceId as Hex,
      q.requestId as Hex,
      amount,
      q.serviceVersion,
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

    this.journal.transition(q.requestId, ["validated"], "simulated", {}, this.owner);

    // 5b. P1: if the server requires Owner approval, consume it exactly once BEFORE anything is signed
    ctx.stage = "signing";
    if (this.o.checkServerApproval) await this.consumeOwnerApproval(q, refuse);

    // 6. sign locally, derive the hash from the signed bytes, persist it BEFORE broadcasting
    if (this.leaseLost) refuse("session_busy", "signing", "payment lease lost before signing");
    if (this.o.requestBudget && this.o.requestBudget.remaining() < this.o.requestBudget.reserveForSigning)
      refuse(
        "request_budget_exhausted",
        "signing",
        `fewer than ${this.o.requestBudget.reserveForSigning} outbound requests left in this invocation; retry`,
      );
    if (this.o.maxSignatures !== undefined && this.signatures >= this.o.maxSignatures)
      refuse("signature_budget_exhausted", "signing", `limit ${this.o.maxSignatures} per process`);
    this.signatures++; // counted before signing is attempted (conservative)
    if (this.o.signatureFuse && !this.o.signatureFuse.consume())
      refuse(
        "signature_budget_exhausted",
        "signing",
        `persistent limit ${this.o.signatureFuse.limit} signatures for this session`,
      );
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
      // H2: a boundary refusal keeps its machine-readable code (e.g. signing_boundary:rpc_chain_mismatch)
      let c: unknown = e;
      while (c instanceof Error && !(c instanceof SigningBoundaryRefusal)) c = c.cause;
      if (c instanceof SigningBoundaryRefusal)
        return refuse(`signing_boundary:${c.code}`, "signing", redact(safeMessage(c)));
      return refuse("signing_not_allowed", "signing", redact(safeMessage(e)));
    }
    const txHash = keccak256(raw);
    // Fenced: commits only while this process holds the session lease and no other payment of the
    // session is unresolved. If it does not commit, the signed bytes are discarded, never broadcast.
    let persisted = false;
    try {
      persisted = this.journal.transition(
        q.requestId,
        ["simulated"],
        "signed",
        {
          txHash,
          nonce,
          gas: gasLimit.toString(),
          feePerGas: feePerGas.toString(),
          calldataHash: keccak256(data),
          signBlock: block.number.toString(),
        },
        this.owner,
      );
    } catch (e) {
      if (e instanceof LeaseLostError)
        refuse("session_busy", "signing", "payment lease lost before broadcast");
      throw e;
    }
    if (!persisted)
      // could not persist: never broadcast an unjournaled payment
      throw new PaymentRefused("journal_unavailable", "signing", undefined, {
        requestId: q.requestId,
        transactionState: "not_signed",
      });
    ctx.signed = true;

    // 7. broadcast. A lost acknowledgement is NOT a failure: the outcome is unknown until reconciled.
    ctx.stage = "broadcast";
    try {
      const returned = await wallet.sendRawTransaction({ serializedTransaction: raw });
      if (returned.toLowerCase() !== txHash.toLowerCase()) {
        this.journal.transition(q.requestId, ["signed"], "reconciliation_required", {
          reason: "rpc_returned_different_hash",
        });
        throw this.unresolvedError(this.journal.get(q.requestId) as JournalRow);
      }
      this.journal.transition(q.requestId, ["signed"], "pending");
    } catch (e) {
      if (e instanceof PaymentRefused) throw e;
      this.journal.transition(q.requestId, ["signed"], "broadcast_unknown", {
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
      throw this.unresolvedError(this.journal.get(q.requestId) as JournalRow);
    }

    // 8-10. confirm, verify, claim: the same state machine reconciliation uses
    ctx.stage = "confirmation";
    const out = await this.advanceOrPending(q.requestId, this.o.receiptTimeoutMs ?? 60_000);
    if (out) return { ...out, recovered: ctx.retry === true };
    throw this.unresolvedError(this.journal.get(q.requestId) as JournalRow);
  }

  // ------------------------------------------------------------------ recovery-only
  /**
   * Recovery-only: returns the result of the ORIGINAL payment identified by (requestId, txHash). It never
   * quotes, signs or broadcasts, whatever the row's state. An unresolved row is reconciled from the chain and
   * claimed; an already delivered row is re-fetched from the Provider's idempotent replay and must equal the
   * stored audit. Anything else is refused with the payment still standing.
   */
  async recoverPayment(requestId: string, txHash: string): Promise<PayResult> {
    if (!usesPaymentJournal(this.capability)) {
      throw new PaymentRefused("plugin_readonly", "preflight", "plugin cannot recover payments", {
        transactionState: "not_signed",
      });
    }
    return this.withSession(async () => {
      const row = this.journal.get(requestId);
      const ids = { requestId, txHash };
      if (!row || !sameAddr(row.session, this.address))
        throw new PaymentRefused(
          "unknown_payment",
          "reconciliation",
          "no payment of this session has that requestId",
          {
            ...ids,
            transactionState: "not_signed",
          },
        );
      if (!row.txHash || !sameHex(row.txHash, txHash))
        throw new PaymentRefused(
          "tx_hash_mismatch",
          "reconciliation",
          "txHash is not the journaled transaction",
          {
            requestId,
            transactionState: row.state,
          },
        );
      if (row.state === "delivered") return this.replayDelivered(row);
      if (row.state === "reconciliation_required") throw this.unresolvedError(row);
      if (PRE_SIGN.includes(row.state) || row.state === "rejected" || row.state === "retry_ready")
        throw new PaymentRefused("not_recoverable", "reconciliation", "no settled payment to recover", {
          ...ids,
          transactionState: row.state,
        });
      // signed / broadcast_unknown / pending / confirmed / reverted / rpc_verified: read-only reconciliation
      const out = await this.advanceOrPending(row.requestId, 0);
      if (out) return { ...out, recovered: true };
      throw this.unresolvedError(this.journal.get(row.requestId) as JournalRow);
    });
  }

  /** Delivered earlier (e.g. before a crash): re-fetch via the Provider's idempotent replay; never pays. */
  private async replayDelivered(row: JournalRow): Promise<PayResult> {
    const stored = this.requireAudits().get(row.requestId);
    const txHash = row.txHash as Hex;
    const target = resolveProviderResource(row.providerUrl, row.resource);
    const ids = { requestId: row.requestId, txHash, transactionState: "delivered" as const };
    if (!stored || !target)
      throw new PaymentRefused("recovery_record_missing", "reconciliation", undefined, ids);
    let body: { data?: unknown; audit?: unknown } = {};
    try {
      const r = await (this.o.fetchImpl ?? fetch)(target.toString(), {
        redirect: "manual",
        headers: { [PAYMENT_HEADERS.requestId]: row.requestId, [PAYMENT_HEADERS.txHash]: txHash },
      });
      if (r.status !== 200) throw new Error(`http ${r.status}`);
      body = (await r.json()) as typeof body;
    } catch (e) {
      throw new PaymentRefused("provider_unavailable", "provider", redact(safeMessage(e)), ids);
    }
    const sha = body.data === undefined ? undefined : sha256(toBytes(JSON.stringify(body.data)));
    if (
      JSON.stringify(body.audit) !== JSON.stringify(stored) ||
      !sha ||
      stored.deliveryMetadata.contentSha256.toLowerCase() !== sha.toLowerCase()
    )
      throw new PaymentRefused(
        "audit_mismatch",
        "provider",
        "replayed delivery differs from the stored audit",
        ids,
      );
    return {
      resource: body.data,
      audit: stored,
      agentVerification: { status: "verified", failedChecks: [], contentSha256Matches: true },
      auditBinding: { independentlyBound: INDEPENDENTLY_BOUND, providerAsserted: PROVIDER_ASSERTED },
      outcome: buildOutcome({
        reasonCode: "delivered",
        stage: "provider",
        ...ids,
      }),
      recovered: true,
    };
  }

  // ------------------------------------------------------------------ reconciliation
  /**
   * Reconciles unresolved rows. Returns a delivery for `resourcePath` if one completes now, or a
   * proven-reverted quote of the same resource to retry with its original requestId.
   */
  private async resumeUnresolved(
    resourcePath: string | undefined,
  ): Promise<PayResult | { retry: JournalRow } | undefined> {
    const j = this.journal;
    // a crashed retry keeps its proven-reverted quote; a fresh quote that never signed is closed
    for (const r of j.abandonedPreSign(this.address))
      j.transition(
        r.requestId,
        PRE_SIGN,
        r.attempt > 0 ? "retry_ready" : "rejected",
        { reason: r.attempt > 0 ? "retry_interrupted" : "abandoned_before_signing" },
        this.owner,
      );
    let delivered: PayResult | undefined;
    for (const row of j.unresolved(this.address)) {
      try {
        // Only the caller of THIS resource may claim (and receive) a recovered payment. Startup reconciliation
        // and calls for other resources stop at rpc_verified, so a delivery can never be consumed silently
        // (which would let a later call for that resource buy it again).
        const mine = resourcePath !== undefined && row.resource === resourcePath;
        const out = await this.advance(row.requestId, 0, mine);
        if (out && mine) delivered ??= { ...out, recovered: true };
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
    const blocking = still.filter((r) => r.state !== "retry_ready");
    if (blocking.length > 0) {
      const same = resourcePath !== undefined ? blocking.find((r) => r.resource === resourcePath) : undefined;
      const row = same ?? (blocking[0] as JournalRow);
      throw this.unresolvedError(
        row,
        same || resourcePath === undefined ? undefined : "unresolved_payment_exists",
      );
    }
    if (resourcePath === undefined) return undefined; // startup: keep proven-reverted quotes for their resource
    const retry = still.find((r) => r.resource === resourcePath);
    // A proven non-payment for ANOTHER resource charged nothing (final, canonical, requestId unused):
    // close it rather than hold the session forever. Its history stays in the journal.
    for (const r of still)
      if (r !== retry)
        j.transition(
          r.requestId,
          ["retry_ready"],
          "rejected",
          { reason: "abandoned_after_proven_revert" },
          this.owner,
        );
    return retry ? { retry } : undefined;
  }

  private unresolvedError(row: JournalRow, reasonOverride?: string): PaymentRefused {
    const stage: OutcomeStage =
      row.state === "reconciliation_required"
        ? "reconciliation"
        : row.state === "broadcast_unknown" || row.state === "signed"
          ? "broadcast"
          : row.state === "pending" || row.state === "reverted" || row.state === "retry_ready"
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

  /**
   * advance() for a row that is already signed: an RPC, explorer or request-budget failure while confirming,
   * verifying or claiming never surfaces as a bare error. The journal row is left as it stands and the caller
   * gets the structured pending outcome with the original requestId and txHash (recover, never re-pay).
   */
  private async advanceOrPending(requestId: string, waitMs: number) {
    try {
      return await this.advance(requestId, waitMs, true);
    } catch (e) {
      if (e instanceof PaymentRefused) throw e;
      const row = this.journal.get(requestId) as JournalRow;
      this.record({
        stage: "confirmation",
        outcome: "pending",
        reason: "confirmation_interrupted",
        detail: redact(safeMessage(e)),
        txHash: row.txHash as Hex,
        serviceId: row.serviceId,
        requestId: row.requestId,
        amountRaw: row.amountRaw,
      });
      throw this.unresolvedError(row);
    }
  }

  /** Drives one journal row forward until it is delivered, terminal, or cannot progress now. */
  private async advance(
    requestId: string,
    waitMs: number,
    /** false: reconcile chain state only and keep an rpc_verified row for its caller to claim. */
    claim = true,
  ): Promise<Omit<PayResult, "recovered"> | undefined> {
    for (let i = 0; i < 8; i++) {
      const row = this.journal.get(requestId);
      if (!row) return undefined;
      const before = row.state;
      if (CHAIN_UNKNOWN.includes(row.state)) await this.reconcileChain(row, waitMs);
      else if (row.state === "reverted") await this.reconcileRevert(row);
      else if (row.state === "confirmed") await this.verifyOwn(row);
      else if (row.state === "rpc_verified") return claim ? this.claim(row) : undefined;
      else return undefined;
      if (this.journal.get(requestId)?.state === before) return undefined; // no progress possible now
    }
    return undefined;
  }

  private async receiptOf(hash: Hex, waitMs = 0): Promise<Rcpt | null> {
    const { publicClient } = this.o;
    try {
      return waitMs > 0
        ? await publicClient.waitForTransactionReceipt({ hash, timeout: waitMs, pollingInterval: 250 })
        : await publicClient.getTransactionReceipt({ hash });
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError || e instanceof WaitForTransactionReceiptTimeoutError)
        return null;
      throw e;
    }
  }

  private requestIdUsed(row: JournalRow): Promise<boolean> {
    return this.o.publicClient.readContract({
      address: this.o.cfg.vault,
      abi: policyVaultAbi,
      functionName: "isRequestIdUsed",
      args: [row.requestId as Hex],
    });
  }

  /** Every vault Receipt log for this requestId since the first attempt was signed. */
  private async receiptLogsFor(row: JournalRow) {
    const { publicClient, cfg } = this.o;
    const first = this.journal.attempts(row.requestId)[0]?.signBlock ?? row.signBlock;
    const ev = getAbiItem({ abi: policyVaultAbi, name: "Receipt" }) as AbiEvent;
    const logs = await getLogsChunked(publicClient, cfg.vault, [ev], {
      fromBlock: BigInt(first ?? cfg.deploymentBlock.toString()),
      toBlock: await publicClient.getBlockNumber({ cacheTime: 0 }),
    });
    return logs.filter((l) => (l.topics[3] ?? "").toLowerCase() === row.requestId.toLowerCase());
  }

  /**
   * Determines what happened to a signed transaction using only chain evidence: the precomputed
   * hash, PolicyVault.isRequestIdUsed, the indexed Receipt log, and the sender's nonce. Nonce
   * advancement alone never releases a payment: see proveNonceReplaced. A missing response is never
   * treated as failure.
   */
  private async reconcileChain(row: JournalRow, waitMs: number): Promise<void> {
    const { publicClient } = this.o;
    const hash = row.txHash as Hex;
    const r1 = await this.receiptOf(hash, waitMs);
    if (r1) return this.applyReceipt(row, r1);
    if (await this.requestIdUsed(row)) {
      const matching = await this.receiptLogsFor(row);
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
      if (mined > row.nonce) return this.proveNonceReplaced(row);
    }
    // in the mempool, dropped, or the RPC is lagging: stay unresolved
    if (row.state === "pending" && waitMs > 0)
      this.journal.setReason(row.requestId, "pending", "confirmation_timeout");
  }

  /**
   * Rule for "definitively not accepted" (all must hold, else the row stays unresolved):
   *  1. the sender's nonce at the FINAL head is past ours (nonce consumed in final history);
   *  2. the exact transaction that consumed our nonce is identified (binary search of the sender's
   *     nonce by block, then the block's transactions), is for this chain, and is not ours;
   *  3. its receipt's block is final and canonical;
   *  4. the requestId is unused and no vault Receipt exists for it;
   *  5. our own hash still has no receipt, and the consumer's block is still canonical (re-checked last).
   * The attempt is then recorded as rejected and the quote becomes `retry_ready` (same requestId, §4.7).
   */
  private async proveNonceReplaced(row: JournalRow): Promise<void> {
    const { publicClient, cfg } = this.o;
    const nonce = row.nonce as number;
    const hold = (reason: string) => this.journal.setReason(row.requestId, row.state, reason);
    const F = await finalHead(publicClient, this.finality);
    if (F === null) return hold("finality_unavailable");
    const countAt = (b: bigint) =>
      publicClient.getTransactionCount({ address: this.address, blockNumber: b });
    if ((await countAt(F)) <= nonce) return hold("nonce_consumed_awaiting_finality");
    // binary search: first block in (lo, F] whose post-state nonce exceeds ours
    let lo = BigInt(row.signBlock ?? cfg.deploymentBlock.toString());
    if (lo > F || (await countAt(lo)) > nonce) return hold("nonce_consumer_unidentified");
    let hi = F;
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if ((await countAt(mid)) > nonce) hi = mid;
      else lo = mid;
    }
    const block = await publicClient.getBlock({ blockNumber: hi, includeTransactions: true });
    const consumer = block.transactions.find(
      (t) => typeof t === "object" && isAddressEqual(t.from, this.address) && t.nonce === nonce,
    );
    if (!consumer || typeof consumer !== "object" || consumer.chainId !== cfg.chainId)
      return hold("nonce_consumer_unidentified");
    const ours = (row.txHash ?? "").toLowerCase();
    if (consumer.hash.toLowerCase() === ours) {
      const mine = await this.receiptOf(consumer.hash);
      if (mine) return this.applyReceipt(row, mine);
      return hold("nonce_consumer_unidentified");
    }
    const rc = await this.receiptOf(consumer.hash);
    if (
      !rc ||
      (rc.blockHash ?? "").toLowerCase() !== (block.hash ?? "").toLowerCase() ||
      !(await isFinalCanonical(publicClient, this.finality, rc.blockNumber, rc.blockHash))
    )
      return hold("nonce_consumed_awaiting_finality");
    if (await this.requestIdUsed(row)) return; // next pass takes the requestId-used path
    if ((await this.receiptLogsFor(row)).length > 0) {
      this.journal.transition(row.requestId, CHAIN_UNKNOWN, "reconciliation_required", {
        reason: "receipt_event_without_matching_tx",
      });
      return;
    }
    // last re-checks before releasing: our hash still unmined, consumer block still canonical
    const again = await this.receiptOf(row.txHash as Hex);
    if (again) return this.applyReceipt(row, again);
    if (!(await isFinalCanonical(publicClient, this.finality, rc.blockNumber, rc.blockHash)))
      return hold("nonce_consumed_awaiting_finality");
    if (await this.requestIdUsed(row)) return;
    if (
      this.journal.transition(row.requestId, CHAIN_UNKNOWN, "retry_ready", {
        reason: `nonce_consumed_by_other_tx:${consumer.hash.toLowerCase()}`,
      })
    )
      this.journal.noteAttempt(ours, {
        outcome: `rejected:nonce_consumed_by:${consumer.hash.toLowerCase()}`,
      });
  }

  /**
   * A reverted receipt is only a hold: until its block is final and canonical the same signed
   * transaction may be reorganised and re-included successfully. Release (`retry_ready`, same
   * requestId) requires: our receipt reverted; its block final and canonical; requestId unused; no
   * vault Receipt for the requestId; and the receipt re-read unchanged just before release.
   */
  private async reconcileRevert(row: JournalRow): Promise<void> {
    const { publicClient } = this.o;
    const hash = row.txHash as Hex;
    const r = await this.receiptOf(hash);
    if (!r) {
      // the reverted inclusion was reorganised away: the transaction's outcome is unknown again
      this.journal.transition(row.requestId, ["reverted"], "broadcast_unknown", {
        reason: "receipt_disappeared",
      });
      this.journal.noteAttempt(hash, { outcome: "receipt_disappeared" });
      return;
    }
    if (r.status === "success") return this.applyReceipt(row, r);
    if (!(await isFinalCanonical(publicClient, this.finality, r.blockNumber, r.blockHash)))
      return this.journal.setReason(row.requestId, "reverted", "reverted_awaiting_finality");
    if (await this.requestIdUsed(row)) {
      this.journal.transition(row.requestId, ["reverted"], "reconciliation_required", {
        reason: "request_id_used_after_revert",
      });
      return;
    }
    if ((await this.receiptLogsFor(row)).length > 0) {
      this.journal.transition(row.requestId, ["reverted"], "reconciliation_required", {
        reason: "receipt_event_after_revert",
      });
      return;
    }
    const r2 = await this.receiptOf(hash);
    if (
      r2?.status !== "reverted" ||
      r2.blockHash.toLowerCase() !== r.blockHash.toLowerCase() ||
      !(await isFinalCanonical(publicClient, this.finality, r2.blockNumber, r2.blockHash)) ||
      (await this.requestIdUsed(row))
    )
      return; // evidence changed under us: stay held, next pass re-evaluates
    if (this.journal.transition(row.requestId, ["reverted"], "retry_ready", { reason: "proven_reverted" }))
      this.journal.noteAttempt(hash, { outcome: "reverted_final" });
  }

  private applyReceipt(row: JournalRow, rcpt: Rcpt): Promise<void> {
    const base = { serviceId: row.serviceId, requestId: row.requestId, amountRaw: row.amountRaw };
    this.journal.noteAttempt(rcpt.transactionHash, {
      receiptStatus: rcpt.status,
      receiptBlockNumber: rcpt.blockNumber.toString(),
      receiptBlockHash: rcpt.blockHash,
    });
    if (rcpt.status !== "success") {
      if (row.state === "reverted") {
        this.journal.setReason(row.requestId, "reverted", "reverted_awaiting_finality");
        return Promise.resolve();
      }
      this.journal.transition(row.requestId, CHAIN_UNKNOWN, "reverted", {
        reason: "reverted_awaiting_finality",
      });
      this.record({
        stage: "broadcast",
        outcome: "pending",
        reason: "tx_reverted",
        txHash: rcpt.transactionHash,
        ...base,
      });
      return Promise.resolve();
    }
    return this.o.publicClient.getBlock({ blockNumber: rcpt.blockNumber }).then((b) => {
      this.chainTs = Number(b.timestamp);
      if (this.journal.transition(row.requestId, RECEIPT_FROM, "confirmed", { reason: null }))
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
    const target = resolveProviderResource(row.providerUrl, row.resource);
    if (!target) {
      // never claim outside the journaled Provider origin; hold the paid row for the operator
      this.journal.setReason(row.requestId, "rpc_verified", "invalid_resource");
      this.record({ stage: "provider", outcome: "pending", reason: "invalid_resource", txHash, ...base });
      return undefined;
    }
    const url = target.toString();
    let body: { data: unknown; audit: unknown } | undefined;
    for (let i = 0; i <= (this.o.claimRetries ?? 5); i++) {
      let r: Response;
      try {
        r = await f(url, {
          redirect: "manual", // a 3xx is a non-200 claim answer (held below), never followed
          headers: { [PAYMENT_HEADERS.requestId]: row.requestId, [PAYMENT_HEADERS.txHash]: txHash },
        });
      } catch (e) {
        this.journal.setReason(row.requestId, "rpc_verified", "provider_unavailable");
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
        try {
          body = (await r.json()) as { data: unknown; audit: unknown };
        } catch {
          body = { data: undefined, audit: undefined }; // unparseable: fails the audit schema below
        }
        break;
      }
      const err = (await r.json().catch(() => ({}))) as {
        error?: string;
        checks?: { id: string; ok: boolean; detail: string }[];
      };
      // H5: the Provider has RPC-verified the payment but explorer evidence is missing, lagging or temporarily
      // unavailable. The payment stands: keep rpc_verified with the original requestId/txHash, never re-pay.
      const evidencePending = r.status === 402 && err.error === "settlement_evidence_pending";
      if (r.status >= 500 || (r.status === 402 && err.error === "payment_not_confirmed") || evidencePending) {
        if (i < (this.o.claimRetries ?? 5)) {
          await new Promise((res) => setTimeout(res, 500));
          continue;
        }
        const reason =
          r.status >= 500
            ? "provider_unavailable"
            : evidencePending
              ? "provider_settlement_evidence_pending"
              : "provider_claim_pending";
        this.journal.setReason(row.requestId, "rpc_verified", reason);
        this.record({ stage: "provider", outcome: "pending", reason, txHash, ...base });
        return undefined;
      }
      // the Provider rejects what the chain shows as a valid payment: hold, never pay again
      this.journal.transition(row.requestId, ["rpc_verified"], "reconciliation_required", {
        reason: `provider_rejected_claim:${err.error ?? `http_${r.status}`}`,
      });
      // Classified at the recording site: only "the Provider says the chain shows no valid payment" is a
      // provider_vs_chain disagreement. H5 withholding, pending evidence and other refusals are not.
      this.recordDisagreement(
        row,
        `provider_rejected_claim:${err.error ?? `http_${r.status}`}`,
        (err.checks ?? [])
          .filter((c) => c && c.ok === false)
          .map((c) => ({
            field: `provider.check.${c.id}`,
            expected: "pass (the agent's own chain read verified this payment)",
            observed: String(c.detail),
          })),
      );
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

    // Delivery gate: the resource reaches the caller only if EVERY check passes. Any failure holds the
    // payment in reconciliation_required, withholds `data`, and never leads to another payment.
    const hold = (failed: string[], values: Record<string, [unknown, unknown]> = {}) => {
      const reason = `audit_mismatch:${failed.join(",")}`;
      this.journal.transition(row.requestId, ["rpc_verified"], "reconciliation_required", { reason });
      // A malformed audit is a broken answer, not a conflicting observation: not a disagreement.
      if (!(failed.length === 1 && failed[0] === "schema"))
        this.recordDisagreement(
          row,
          "audit_mismatch",
          failed.map((f) => {
            const v = values[f];
            return {
              field: `audit.${f}`,
              expected: v ? String(v[0]) : "agent's independent evidence",
              observed: v ? String(v[1]) : "provider audit",
            };
          }),
        );
      this.record({
        stage: "provider",
        outcome: "failed",
        reason: "audit_mismatch",
        detail: failed.join(","),
        txHash,
        ...base,
      });
      return undefined;
    };
    const parsedAudit = AuditRecordSchema.safeParse(body.audit);
    if (!parsedAudit.success) return hold(["schema"]);
    const audit = parsedAudit.data;
    const mine = await verifyPayment(this.o.publicClient, this.o.cfg, this.expectation(row), txHash);
    // Same representation the Provider hashes: sha256(UTF-8 of JSON.stringify(data)) (provider-api app.ts).
    let contentSha: string | undefined;
    try {
      contentSha = body.data === undefined ? undefined : sha256(toBytes(JSON.stringify(body.data)));
    } catch {
      contentSha = undefined;
    }
    const failed: string[] = [];
    if (mine.status !== "verified")
      failed.push(
        `chain(${
          mine.checks
            .filter((c) => !c.ok)
            .map((c) => c.id)
            .join("|") || mine.status
        })`,
      );
    if (!sameHex(audit.transactionHash, txHash)) failed.push("tx_hash");
    if (!sameHex(audit.requestId, row.requestId)) failed.push("request_id");
    if (!sameAddr(audit.session, this.address)) failed.push("session");
    // Every security-relevant audit field must equal independently obtained evidence: our configuration,
    // the journaled quote, or what verifyPayment read from the chain. Provider values are never evidence.
    const { cfg } = this.o;
    if (audit.network.chainId !== cfg.chainId) failed.push("chain_id");
    if (!sameAddr(audit.vault, cfg.vault)) failed.push("vault");
    if (!sameAddr(audit.token, cfg.token)) failed.push("token");
    if (audit.deliveryMetadata.resource !== row.resource) failed.push("resource");
    // The Market Data response must itself name the resource: an object with an own `resource` equal to
    // the journaled request. Missing, null, non-object or mismatched data is never delivered.
    const d = body.data;
    if (
      typeof d !== "object" ||
      d === null ||
      Array.isArray(d) ||
      !Object.hasOwn(d, "resource") ||
      (d as { resource?: unknown }).resource !== row.resource
    )
      failed.push("data_resource");
    const rc = mine.receipt;
    const tr = mine.transfer;
    if (mine.status === "verified" && rc && tr && mine.blockNumber !== undefined) {
      if (!sameUint(audit.blockNumber, mine.blockNumber)) failed.push("block_number");
      if (!sameAddr(audit.owner, rc.owner)) failed.push("owner");
      if (!sameHex(audit.serviceId, rc.serviceId)) failed.push("service_id");
      if (!sameAddr(audit.payee, rc.payee)) failed.push("payee");
      if (!sameUint(audit.amountRaw, rc.amountRaw)) failed.push("amount");
      if (audit.serviceVersion !== rc.serviceVersion) failed.push("service_version");
      if (audit.appliedTier !== rc.appliedTier) failed.push("applied_tier");
      if (!sameHex(audit.dataWatermark, rc.dataWatermark)) failed.push("data_watermark");
      if (!sameUint(audit.sessionGeneration, rc.sessionGeneration)) failed.push("session_generation");
      if (!sameUint(audit.timestamp, rc.timestamp)) failed.push("timestamp");
      const t = audit.matchingTokenTransfer;
      if (!sameAddr(t.token, tr.token)) failed.push("transfer_token");
      if (!sameAddr(t.from, tr.from)) failed.push("transfer_from");
      if (!sameAddr(t.to, tr.to)) failed.push("transfer_to");
      if (!sameUint(t.valueRaw, tr.valueRaw)) failed.push("transfer_value");
      if (t.logIndex !== tr.logIndex) failed.push("transfer_log_index");
    }
    if (
      contentSha === undefined ||
      audit.deliveryMetadata.contentSha256.toLowerCase() !== contentSha.toLowerCase()
    )
      failed.push("content_sha256");
    if (failed.length > 0) {
      // Concrete expected (agent config / journal / own chain read / received body) vs observed (Provider audit)
      const t = audit.matchingTokenTransfer;
      return hold(failed, {
        tx_hash: [txHash, audit.transactionHash],
        request_id: [row.requestId, audit.requestId],
        session: [this.address, audit.session],
        chain_id: [cfg.chainId, audit.network.chainId],
        vault: [cfg.vault, audit.vault],
        token: [cfg.token, audit.token],
        resource: [row.resource, audit.deliveryMetadata.resource],
        data_resource: [row.resource, (d as { resource?: unknown } | null)?.resource],
        content_sha256: [contentSha, audit.deliveryMetadata.contentSha256],
        block_number: [mine.blockNumber, audit.blockNumber],
        owner: [rc?.owner, audit.owner],
        service_id: [rc?.serviceId, audit.serviceId],
        payee: [rc?.payee, audit.payee],
        amount: [rc?.amountRaw, audit.amountRaw],
        service_version: [rc?.serviceVersion, audit.serviceVersion],
        applied_tier: [rc?.appliedTier, audit.appliedTier],
        data_watermark: [rc?.dataWatermark, audit.dataWatermark],
        session_generation: [rc?.sessionGeneration, audit.sessionGeneration],
        timestamp: [rc?.timestamp, audit.timestamp],
        transfer_token: [tr?.token, t.token],
        transfer_from: [tr?.from, t.from],
        transfer_to: [tr?.to, t.to],
        transfer_value: [tr?.valueRaw, t.valueRaw],
        transfer_log_index: [tr?.logIndex, t.logIndex],
      });
    }

    // Delivery commits only if THIS process still moves the row out of rpc_verified. Another process may
    // have held it (reconciliation_required) or delivered it meanwhile; then nothing is stored and the
    // resource is not returned. The audit is written in the same SQLite transaction as the transition
    // (both on the journal's connection when the journal shares the AuditStore database, the default).
    const delivered = this.journal.tx(() => {
      if (!this.journal.transition(row.requestId, ["rpc_verified"], "delivered", { reason: null }))
        return false;
      if (!this.o.audits) throw new Error("payment-capable mode requires an AuditStore");
      this.o.audits.put(audit);
      return true;
    });
    if (!delivered) return undefined;
    this.record({ stage: "provider", outcome: "success", txHash, ...base });
    // H6 recovery evidence: an ambiguous broadcast (lost acknowledgement) settled by the ORIGINAL transaction.
    const path = this.journal.transitions(row.requestId).map((t) => t.to);
    if (path.includes("broadcast_unknown"))
      try {
        this.o.disagreements?.recordRecovery?.({
          requestId: row.requestId,
          txHash,
          chainId: this.o.cfg.chainId,
          vault: this.o.cfg.vault,
          recordedBy: `mcp-agent:${this.o.runtime}`,
          fromState: "broadcast_unknown",
          toState: "delivered",
          method: "receipt_by_original_tx_hash",
          evidenceRefs: [`tx:${txHash}`, `journal:${path.join(">")}`],
        });
      } catch {
        // evidence recording never changes the delivered outcome
      }
    return {
      resource: body.data,
      audit,
      agentVerification: {
        status: mine.status,
        failedChecks: [],
        contentSha256Matches: true,
      },
      auditBinding: { independentlyBound: INDEPENDENTLY_BOUND, providerAsserted: PROVIDER_ASSERTED },
      outcome: buildOutcome({
        reasonCode: "delivered",
        stage: "provider",
        transactionState: "delivered",
        requestId: row.requestId,
        txHash,
      }),
    };
  }

  /** Appends a provider_vs_chain disagreement; never throws, never changes the hold. */
  /** Ledger write failures since start (observable; never changes a decision). */
  ledgerWriteFailures = 0;

  private recordDisagreement(
    row: JournalRow,
    reasonCode: string,
    fields: { field: string; expected: string; observed: string }[],
  ) {
    safeRecord(
      this.o.disagreements,
      {
        type: "provider_vs_chain",
        correlationId: row.requestId,
        requestId: row.requestId,
        ...(row.txHash ? { txHash: row.txHash } : {}),
        chainId: this.o.cfg.chainId,
        vault: this.o.cfg.vault,
        recordedBy: `mcp-agent:${this.o.runtime}`,
        sources: [
          { role: "expected", kind: "rpc", identity: sourceIdentity(this.o.cfg.rpcUrl) },
          { role: "observed", kind: "provider", identity: sourceIdentity(row.providerUrl) },
        ],
        fields,
        reasonCode,
        evidenceRefs: row.txHash ? [`tx:${row.txHash}`] : [],
      },
      (m) => {
        this.ledgerWriteFailures++;
        console.error(m);
      },
    );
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
    const store = !usesPaymentJournal(this.capability)
      ? AuditStore.openReadOnly(this.o.mcpDbPath as string)
      : (this.o.audits as AuditStore);
    try {
      const audits = store.listForSession(this.address, limit);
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
    } finally {
      if (!usesPaymentJournal(this.capability)) store.close();
    }
  }
}
