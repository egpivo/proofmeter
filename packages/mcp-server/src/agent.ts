import {
  type AuditRecord,
  AuditRecordSchema,
  chainFor,
  DEMO_SERVICE_ID,
  DEMO_SERVICE_LABEL,
  getLogsChunked,
  type MeterSnapshot,
  meterSnapshot,
  type NetworkConfig,
  PAY_FUNCTION,
  PAYMENT_HEADERS,
  type PaymentAttempt,
  PaymentRequiredBodySchema,
  type PaymentRequirement,
  policyVaultAbi,
  requiresLegacyTx,
  revertErrorName,
  safeMessage,
  serviceRegistryAbi,
  type TelemetrySink,
  verifyPayment,
  ZERO_ATTESTATION,
} from "@proofmeter/shared";
import {
  type AbiEvent,
  type Address,
  createWalletClient,
  erc20Abi,
  getAbiItem,
  type Hex,
  http,
  isAddressEqual,
  type PublicClient,
  sha256,
  toBytes,
} from "viem";
import type { AuditStore } from "./audit-store.js";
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
}

/** Fail-closed refusal with a stable machine-readable reason. */
export class PaymentRefused extends Error {
  constructor(
    readonly reason: string,
    readonly stage: PaymentAttempt["stage"],
    detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
  /** Budget/velocity meter at refusal time (attached by payAndCall when the payment amount is known). */
  meter?: MeterSnapshot;
}

const KNOWN_LABELS: Record<string, string> = { [DEMO_SERVICE_ID.toLowerCase()]: DEMO_SERVICE_LABEL };
const fmt = (raw: bigint, decimals: number) => {
  const s = raw.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals) || "0"}.${s.slice(-decimals)}`;
};

export class ProofMeterAgent {
  constructor(private readonly o: AgentOptions) {}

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
  async payAndCall(resourcePath: string, maxAmountRaw?: bigint) {
    const ctx: { amount?: bigint } = {};
    this.chainTs = undefined;
    try {
      return await this.payAndCallInner(resourcePath, maxAmountRaw, ctx);
    } catch (e) {
      if (e instanceof PaymentRefused && ctx.amount !== undefined) {
        try {
          e.meter = (await this.getBudget(ctx.amount)).meter;
        } catch {
          // meter is best-effort; the refusal itself stands
        }
      }
      throw e;
    }
  }

  private async payAndCallInner(
    resourcePath: string,
    maxAmountRaw: bigint | undefined,
    ctx: { amount?: bigint },
  ) {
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
      throw new PaymentRefused(reason, stage, detail);
    };

    // 3. validate the requirement against our own configuration (never trust the provider)
    this.validateRequirement(req, refuse);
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

    // 6-7. submit with the session signer and wait for confirmation
    const wallet = createWalletClient({
      account: signer.account,
      chain: chainFor(cfg),
      transport: http(cfg.rpcUrl),
    });
    let txHash: Hex;
    try {
      txHash = await wallet.writeContract({
        ...v,
        functionName: "pay",
        args,
        gas: (gas * 12n) / 10n,
        ...(requiresLegacyTx(cfg.chainId) ? { type: "legacy" as const } : {}),
      });
    } catch (e) {
      this.record({
        stage: "broadcast",
        outcome: "failed",
        reason: "send_failed",
        detail: safeMessage(e),
        ...base,
      });
      throw new PaymentRefused("send_failed", "broadcast", safeMessage(e));
    }
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (rcpt.status !== "success") {
      this.record({ stage: "broadcast", outcome: "failed", reason: "tx_reverted", txHash, ...base });
      throw new PaymentRefused("tx_reverted", "broadcast", txHash);
    }
    this.chainTs = Number((await publicClient.getBlock({ blockNumber: rcpt.blockNumber })).timestamp);
    this.record({ stage: "broadcast", outcome: "success", txHash, ...base });

    // 8. claim the resource with the transaction hash
    let body: { data: unknown; audit: unknown } | undefined;
    for (let i = 0; i <= (this.o.claimRetries ?? 5); i++) {
      const r = await f(url, {
        headers: { [PAYMENT_HEADERS.requestId]: req.requestId, [PAYMENT_HEADERS.txHash]: txHash },
      });
      if (r.status === 200) {
        body = (await r.json()) as { data: unknown; audit: unknown };
        break;
      }
      const err = (await r.json().catch(() => ({}))) as { error?: string };
      if (!(r.status === 402 && err.error === "payment_not_confirmed")) {
        this.record({
          stage: "provider",
          outcome: "failed",
          reason: err.error ?? `http_${r.status}`,
          txHash,
          ...base,
        });
        throw new PaymentRefused("provider_rejected_claim", "provider", err.error ?? `http ${r.status}`);
      }
      await new Promise((res) => setTimeout(res, 500));
    }
    if (!body) throw new PaymentRefused("provider_claim_timeout", "provider", txHash);

    // 9. independently re-verify the provider's audit before trusting it
    const audit = AuditRecordSchema.parse(body.audit);
    const mine = await verifyPayment(
      publicClient,
      cfg,
      {
        requestId: req.requestId as Hex,
        serviceId: req.serviceId as Hex,
        amountRaw: amount,
        serviceVersion: req.serviceVersion,
        payee: req.payee as Address,
      },
      txHash,
    );
    const hashOk = audit.deliveryMetadata.contentSha256 === sha256(toBytes(JSON.stringify(body.data)));
    const auditMatches =
      audit.transactionHash.toLowerCase() === txHash.toLowerCase() &&
      audit.requestId.toLowerCase() === req.requestId.toLowerCase() &&
      isAddressEqual(audit.session as Address, signer.address);
    if (mine.status !== "verified" || !auditMatches) {
      this.record({ stage: "provider", outcome: "failed", reason: "audit_mismatch", txHash, ...base });
      throw new PaymentRefused("audit_mismatch", "provider");
    }
    this.o.audits.put(audit);
    this.record({ stage: "provider", outcome: "success", txHash, ...base });
    return {
      resource: body.data,
      audit,
      agentVerification: {
        status: mine.status,
        failedChecks: mine.checks.filter((c) => !c.ok).map((c) => c.id),
        contentSha256Matches: hashOk,
      },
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
