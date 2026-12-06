import {
  AEVUM_CHAIN_ID,
  type ApprovalRef,
  type AuditRecord,
  buildAudit,
  buildOutcome,
  type Check,
  ConcurrencyGate,
  crossVerifyWithExplorer,
  type DisagreementSink,
  EXPLORER_CHAIN_IDENTITY_NOTE,
  EXPLORER_COMPARED_FIELDS,
  FixedWindowLimiter,
  GateTimeoutError,
  type IntentView,
  intentViewIsConsistent,
  type Lease,
  leaseFrom,
  type NetworkConfig,
  newRequestId,
  PAY_FUNCTION,
  PAYMENT_HEADERS,
  type PaymentRequirement,
  type QuoteBinding,
  quoteHash,
  SETTLEMENT_EVIDENCE_INTERPRETATION,
  SETTLEMENT_EVIDENCE_SCHEMA,
  type SettlementEvidence,
  type SettlementExplorer,
  safeMessage,
  safeRecord,
  serviceRegistryAbi,
  sourceIdentity,
  type TelemetrySink,
  type TransactionState,
  verifyPayment as verifyPaymentOnChain,
  withTimeout,
} from "@proofmeter/shared";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  type Address,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  isHex,
  type PublicClient,
  sha256,
  toBytes,
} from "viem";
import { marketDataFixture } from "./fixtures.js";
import { QuoteStore } from "./store.js";

export interface ProviderOptions {
  cfg: NetworkConfig;
  publicClient: PublicClient;
  serviceId: Hex;
  dbPath: string;
  telemetry?: TelemetrySink;
  minConfirmations?: number;
  logger?: boolean;
  /**
   * H5 explorer used to cross-verify settlement evidence before delivery. REQUIRED on Aevum (chain 44005):
   * there is no RPC-only fallback. Optional on local chains, where the audit records `not_configured`.
   */
  explorer?: SettlementExplorer;
  /**
   * H6 disagreement ledger (separate database). Confirmed rpc_vs_explorer and agent_claim_vs_chain
   * disagreements are appended. Recording never changes the decision (no delivery stays no delivery).
   */
  disagreements?: DisagreementSink;
  /** Opt-in adversarial provider content for the Codex prompt-injection demo; off by default. */
  demoPromptInjection?: boolean;
  /** Restrict the injected content to one verified session address (normally the Codex session). */
  demoPromptInjectionSession?: Address;
  /**
   * Multi-tenant mode (Model A). When set, every quote must name the payer's vault and session in the
   * x-proofmeter-vault / x-proofmeter-session headers (from the agent's OWN validated config, never model
   * input). The vault must be a registered, runtime-verified tenant vault and the session an active
   * registered session OF THAT vault, otherwise no quote is issued. Settlement is verified against the
   * quote's vault (tx.to, Receipt emitter) and the Receipt's session must equal the quote's session.
   */
  multiVault?: {
    isRegisteredVault(vault: Address): boolean;
    isActiveSession(vault: Address, session: Address): boolean;
  };
  /**
   * P1 optional Owner approval (multi-tenant only; OFF by default: agents pay autonomously within the
   * PolicyVault's on-chain limits). `requireApproval` is the ONE server-side switch for both halves:
   *  - each 402 quote creates a server-side payment intent from the Provider's OWN quote fields, and the
   *    agent surface reports `approvalRequired: true`, so the plugin's pre-sign gate engages;
   *  - a claim is delivered only if that intent was consumed (backstop against a client that skipped it).
   * Off: no intents, `approvalRequired: false`, normal delivery. The agent surface never approves.
   */
  approvals?: ApprovalPort;
  requireApproval?: boolean;
  /**
   * Abuse controls for /v1/market-data (defaults in PROVIDER_LIMIT_DEFAULTS). They run in an onRequest hook,
   * BEFORE any SQLite or RPC work. Limits are per server-observed client address (`req.ip`), never per
   * public session address, so one tenant's quota cannot be exhausted by naming its session.
   * Single-process state: see @proofmeter/shared rate-limit.ts for the multi-instance caveat.
   */
  limits?: Partial<ProviderLimits>;
  /**
   * Reverse proxies whose X-Forwarded-For is honoured (Fastify `trustProxy`). Default false: the client
   * address is the socket peer and forwarding headers are ignored.
   */
  trustProxy?: string[] | false;
  /**
   * Who runs the quote-retention sweep. "interval" (default): this app, every sweepIntervalMs (Node services).
   * "host": the embedding runtime calls `proofmeterSweepQuotes()` at least every sweepIntervalMs (the
   * Cloudflare Durable Object alarm, where timers do not outlive a request). Same policy either way.
   */
  sweepScheduler?: "interval" | "host";
  /** Clock for limiter windows and quote retention (tests). */
  now?: () => number;
}

export interface ProviderLimits {
  /** Quote requests (no payment proof) per client address per window. Over the limit: 429. */
  quotePerIp: number;
  /** Claim requests (payment proof) per client address per window. Over the limit: 503 (retryable). */
  claimPerIp: number;
  /** Quotes issued by the whole process per window (global backpressure). Over the limit: 503. */
  quoteGlobal: number;
  windowMs: number;
  /** Tracked client addresses per limiter (bounded state). */
  maxTrackedClients: number;
  /**
   * Quote/claim requests holding a permit at once; beyond it: 503 immediately (no queue). A permit is held
   * until the response is finished AND every RPC operation the request started has settled, so a timed-out
   * RPC that is still running keeps counting against this bound.
   */
  concurrency: number;
  /**
   * HTTP answer deadline for each RPC step (registry read, payment verification). It does NOT free the
   * permit; the transport's own timeout (server.ts) is what ends the abandoned call.
   */
  rpcTimeoutMs: number;
  /**
   * Unclaimed quotes never seen paid are deleted after this age (Owner decision: 7 days). A payment whose
   * FIRST claim arrives later than this is answered unknown_request_id (the agent's journal keeps the tx for
   * reconciliation). Delivered quotes and quotes with verified on-chain payment are never deleted.
   */
  quoteRetentionSec: number;
  /**
   * Rows deleted per sweep (bounded cleanup). Must exceed the most quotes that can be issued between two
   * sweeps (quoteGlobal per windowMs, scaled to sweepIntervalMs), or the app refuses to build.
   */
  sweepBatch: number;
  sweepIntervalMs: number;
}

export const PROVIDER_LIMIT_DEFAULTS: ProviderLimits = {
  quotePerIp: 30,
  claimPerIp: 120,
  quoteGlobal: 60,
  windowMs: 60_000,
  maxTrackedClients: 10_000,
  concurrency: 32,
  rpcTimeoutMs: 10_000,
  quoteRetentionSec: 7 * 86_400,
  sweepBatch: 500,
  sweepIntervalMs: 60_000,
};

declare module "fastify" {
  interface FastifyInstance {
    /** Runs one bounded retention sweep now; returns the number of quotes deleted. */
    proofmeterSweepQuotes(): number;
    /** Permits currently held (requests in flight plus timed-out RPC calls that have not settled). */
    proofmeterPermitsInUse(): number;
  }
  interface FastifyRequest {
    proofmeterLease?: Lease;
  }
}

const SYMBOL = /^[A-Z]{1,10}$/;
const isTxHash = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const nowIso = () => new Date().toISOString();

/** Provider error body: legacy `error` field plus the shared outcome envelope (Issue #13 §4). */
/** A tenant-registry read: a decision (true/false) or "unavailable" (never conflated with "not registered"). */
function registryCheck(fn: () => boolean): boolean | "unavailable" {
  try {
    return fn();
  } catch {
    return "unavailable";
  }
}

function pe(code: string, extra: Record<string, unknown> = {}, requestId?: string, txHash?: string) {
  const state: TransactionState =
    code === "payment_not_confirmed" ||
    code === "verification_unavailable" ||
    code === "settlement_evidence_pending" ||
    code === "registry_unavailable"
      ? "pending"
      : code === "settlement_evidence_disagreement"
        ? "reconciliation_required" // paid on chain (RPC-verified) but not corroborated: hold, never re-pay
        : "rejected";
  return {
    error: code,
    ...buildOutcome({
      reasonCode: code,
      stage: "provider",
      transactionState: state,
      ...(requestId ? { requestId } : {}),
      ...(txHash ? { txHash } : {}),
    }),
    ...extra,
  };
}

export interface DeliveryResponse {
  data: unknown;
  audit: AuditRecord;
}

/** The ApprovalStore operations the Provider uses (see @proofmeter/shared/node ApprovalStore). */
export interface ApprovalPort {
  createForQuote(q: QuoteBinding & { session: Address }): IntentView;
  byRequestId(requestId: string): IntentView | undefined;
  consume(requestId: string, expectedHash: string): IntentView;
}

const APPROVAL_STATUS: Record<string, number> = {
  intent_not_found: 404,
  intent_hash_mismatch: 409,
  intent_expired: 409,
  intent_rejected: 409,
  intent_not_approved: 409,
  intent_already_consumed: 409,
  intent_integrity: 409,
};

export function buildProviderApp(o: ProviderOptions): FastifyInstance {
  if (o.requireApproval !== undefined && typeof o.requireApproval !== "boolean")
    throw new Error("requireApproval must be a boolean");
  if ((o.approvals || o.requireApproval) && !o.multiVault)
    throw new Error(
      "payment approvals require the multi-tenant Provider (quotes bound to vault and session)",
    );
  if (o.requireApproval && !o.approvals) throw new Error("requireApproval needs an approval store");
  if (o.cfg.chainId === AEVUM_CHAIN_ID && !o.explorer)
    throw new Error("Aevum requires an explorer for H5 settlement cross-verification (no RPC-only fallback)");
  const app = Fastify({ logger: o.logger ?? false, trustProxy: o.trustProxy ?? false });
  const store = new QuoteStore(o.dbPath);
  const L: ProviderLimits = { ...PROVIDER_LIMIT_DEFAULTS, ...o.limits };
  const clock = o.now ?? Date.now;
  const limiter = (limit: number, maxKeys = L.maxTrackedClients) =>
    new FixedWindowLimiter({ limit, windowMs: L.windowMs, maxKeys, now: clock });
  const quoteIp = limiter(L.quotePerIp);
  const claimIp = limiter(L.claimPerIp);
  const quoteGlobal = limiter(L.quoteGlobal, 1);
  const gate = new ConcurrencyGate(L.concurrency);
  app.decorate("proofmeterPermitsInUse", () => gate.inFlight);
  // Cleanup must outpace the maximum ingestion: quotes issuable between two sweeps < rows deleted per sweep.
  const maxIssuedPerSweep = Math.ceil((L.quoteGlobal * L.sweepIntervalMs) / L.windowMs);
  if (maxIssuedPerSweep >= L.sweepBatch)
    throw new Error(
      `quote cleanup cannot keep up: up to ${maxIssuedPerSweep} quotes per sweep interval >= sweepBatch ${L.sweepBatch}`,
    );
  /** Answers by the RPC deadline, but keeps the request's permit until the operation really settles. */
  const rpc = <T>(req: FastifyRequest, p: Promise<T>): Promise<T> =>
    withTimeout(req.proofmeterLease ? req.proofmeterLease.track(p) : p, L.rpcTimeoutMs);
  const sweep = () =>
    store.purgeStaleIssued(new Date(clock() - L.quoteRetentionSec * 1000).toISOString(), L.sweepBatch);
  app.decorate("proofmeterSweepQuotes", sweep);
  const sweeper =
    (o.sweepScheduler ?? "interval") === "interval"
      ? setInterval(() => {
          try {
            sweep();
          } catch (e) {
            app.log.warn({ err: safeMessage(e) }, "quote retention sweep failed");
          }
        }, L.sweepIntervalMs)
      : undefined;
  sweeper?.unref();
  app.addHook("onClose", async () => {
    if (sweeper) clearInterval(sweeper);
    store.close();
  });

  const record = (
    outcome: "success" | "blocked" | "failed" | "pending",
    fields: { requestId?: string; txHash?: string; reason?: string; detail?: string; session?: string },
  ) =>
    o.telemetry?.record({
      ts: Math.floor(Date.now() / 1000),
      source: "provider-api",
      stage: "provider",
      outcome,
      runtime: "provider",
      session: fields.session ?? "unknown",
      serviceId: o.serviceId,
      ...(fields.requestId ? { requestId: fields.requestId } : {}),
      ...(fields.txHash ? { txHash: fields.txHash } : {}),
      ...(fields.reason ? { reason: fields.reason } : {}),
      ...(fields.detail ? { detail: fields.detail } : {}),
    });

  // Ledger write failures are observable (here and on stderr) but never change a payment/delivery decision.
  let ledgerWriteFailures = 0;
  const ledgerError = (message: string) => {
    ledgerWriteFailures++;
    console.error(message);
  };
  app.get("/health", async () => ({
    ok: true,
    chainId: o.cfg.chainId,
    vault: o.cfg.vault,
    ...(o.disagreements ? { ledgerWriteFailures } : {}),
  }));

  app.get<{ Params: { requestId: string } }>("/v1/audits/:requestId", async (req, reply) => {
    const q = store.get(req.params.requestId);
    if (q?.status !== "delivered" || !q.responseJson) return reply.code(404).send(pe("not_found"));
    return (JSON.parse(q.responseJson) as DeliveryResponse).audit;
  });

  const busy = (reply: FastifyReply, code: string, retryAfterSec: number) =>
    reply.code(503).header("retry-after", String(retryAfterSec)).send(pe(code));
  // Abuse controls, before any SQLite/RPC work. Claims (payment already on chain) are never answered with a
  // 4xx by these controls: the agent treats 5xx as retryable and keeps the payment pending, never re-pays.
  const marketDataGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    const isClaim =
      req.headers[PAYMENT_HEADERS.requestId] !== undefined ||
      req.headers[PAYMENT_HEADERS.txHash] !== undefined;
    if (isClaim) {
      const d = claimIp.hit(req.ip);
      if (!d.ok) return busy(reply, "provider_busy", d.retryAfterSec);
    } else {
      const d = quoteIp.hit(req.ip);
      if (!d.ok) {
        record("blocked", { reason: "rate_limited" });
        return reply.code(429).header("retry-after", String(d.retryAfterSec)).send(pe("rate_limited"));
      }
      const g = quoteGlobal.hit("*");
      if (!g.ok) return busy(reply, "provider_busy", g.retryAfterSec);
    }
    const release = gate.tryAcquire();
    if (!release) return busy(reply, "provider_busy", 1);
    req.proofmeterLease = leaseFrom(release);
  };
  const releaseSlot = async (req: FastifyRequest) => req.proofmeterLease?.finish();

  // ---- P1 agent surface for Owner approvals. Read and consume only: approval happens in the Owner Dashboard.
  // The requestId is the quote's existing 32-byte bearer reference (as for claims). Multi-tenant only; the
  // plugin asks this surface whether approval is required, so the server config alone decides.
  const approvalMode = o.requireApproval === true;
  if (o.multiVault) {
    const ap = approvalMode ? o.approvals : undefined;
    const approvalGuard = async (req: FastifyRequest, reply: FastifyReply) => {
      const d = claimIp.hit(req.ip);
      if (!d.ok) return busy(reply, "provider_busy", d.retryAfterSec);
    };
    app.get<{ Params: { requestId: string } }>(
      "/v1/approvals/:requestId",
      { onRequest: approvalGuard },
      async (req, reply) => {
        if (!isTxHash(req.params.requestId)) return reply.code(400).send(pe("invalid_request_id"));
        if (!ap) return reply.code(200).send({ approvalRequired: false });
        const v = ap.byRequestId(req.params.requestId);
        if (!v) return reply.code(404).send(pe("intent_not_found"));
        return reply.code(200).send({ approvalRequired: true, intent: v });
      },
    );
    app.post<{ Params: { requestId: string } }>(
      "/v1/approvals/:requestId/consume",
      { onRequest: approvalGuard },
      async (req, reply) => {
        if (!isTxHash(req.params.requestId)) return reply.code(400).send(pe("invalid_request_id"));
        const h = (req.body as { intentHash?: unknown } | undefined)?.intentHash;
        if (typeof h !== "string" || !isTxHash(h)) return reply.code(400).send(pe("invalid_intent_hash"));
        if (!ap) return reply.code(409).send(pe("approvals_disabled"));
        try {
          const v = ap.consume(req.params.requestId, h);
          record("success", { requestId: v.requestId, reason: "approval_consumed", session: v.session });
          return reply.code(200).send({ intent: v });
        } catch (e) {
          const c = (e as { code?: string }).code ?? "";
          if (c in APPROVAL_STATUS) {
            record("blocked", { requestId: req.params.requestId, reason: c });
            return reply.code(APPROVAL_STATUS[c] as number).send(pe(c));
          }
          throw e;
        }
      },
    );
    // An agent can never approve or reject: only the authenticated Owner, in the Dashboard (Tenant API).
    for (const action of ["approve", "reject"])
      app.post(`/v1/approvals/:requestId/${action}`, async (_req, reply) =>
        reply.code(403).send(pe("agent_cannot_approve")),
      );
  }

  let quotesSinceSweep = 0;
  app.get<{ Params: { symbol: string } }>(
    "/v1/market-data/:symbol",
    { onRequest: marketDataGuard, onResponse: releaseSlot, onRequestAbort: releaseSlot },
    async (req, reply) => {
      const symbol = req.params.symbol.toUpperCase();
      if (!SYMBOL.test(symbol)) return reply.code(400).send(pe("invalid_symbol"));
      const resource = `/v1/market-data/${symbol}`;
      const ridHeader = req.headers[PAYMENT_HEADERS.requestId];
      const txHeader = req.headers[PAYMENT_HEADERS.txHash];

      // ---- 1. no payment proof: quote and answer HTTP 402
      if (ridHeader === undefined && txHeader === undefined) {
        let quoteVault: Address = o.cfg.vault;
        let quoteSession: Address | undefined;
        if (o.multiVault) {
          const hv = req.headers[PAYMENT_HEADERS.vault];
          const hs = req.headers[PAYMENT_HEADERS.session];
          if (typeof hv !== "string" || !isAddress(hv) || typeof hs !== "string" || !isAddress(hs))
            return reply.code(400).send(pe("vault_and_session_required"));
          quoteVault = getAddress(hv);
          quoteSession = getAddress(hs);
          const mv = o.multiVault;
          const vaultOk = registryCheck(() => mv.isRegisteredVault(quoteVault));
          const sessionOk =
            vaultOk === true
              ? registryCheck(() => mv.isActiveSession(quoteVault, quoteSession as Address))
              : vaultOk;
          if (vaultOk === "unavailable" || sessionOk === "unavailable") {
            record("blocked", { reason: "registry_unavailable", session: quoteSession });
            return reply.code(503).send(pe("registry_unavailable"));
          }
          if (!vaultOk) {
            record("blocked", { reason: "unknown_vault", session: quoteSession });
            return reply.code(403).send(pe("unknown_vault"));
          }
          if (!sessionOk) {
            record("blocked", { reason: "unknown_session", session: quoteSession });
            return reply.code(403).send(pe("unknown_session"));
          }
        }
        // P3 (single-vault): vault/session headers are ignored and never stored, so a quote issued here is
        // never tenant-bound; the shipped agent refuses a quote for another vault before signing (wrong_vault).
        let service: readonly [Address, Address, bigint, number, boolean];
        try {
          service = await rpc(
            req,
            o.publicClient.readContract({
              address: o.cfg.registry,
              abi: serviceRegistryAbi,
              functionName: "getService",
              args: [o.serviceId],
            }),
          );
        } catch (e) {
          if (!(e instanceof GateTimeoutError)) throw e;
          record("failed", { reason: "rpc_timeout" });
          return busy(reply, "rpc_timeout", 1);
        }
        const [provider, payee, price, version, active] = service;
        if (provider === "0x0000000000000000000000000000000000000000" || !active)
          return reply.code(503).send(pe("service_unavailable"));
        const requestId = newRequestId();
        const issuedAt = new Date(clock()).toISOString(); // same clock as retention
        store.insert({
          requestId,
          resource,
          serviceId: o.serviceId,
          amountRaw: price.toString(),
          serviceVersion: Number(version),
          payee,
          issuedAt,
          ...(o.multiVault ? { vault: quoteVault, session: quoteSession as Address } : {}),
        });
        let approval: ApprovalRef | undefined;
        if (approvalMode && o.approvals) {
          try {
            const i = o.approvals.createForQuote({
              chainId: o.cfg.chainId,
              token: o.cfg.token,
              vault: quoteVault,
              session: quoteSession as Address,
              serviceId: o.serviceId,
              serviceVersion: Number(version),
              amountRaw: price.toString(),
              payee,
              requestId,
              resource,
              issuedAt,
            });
            approval = {
              intentId: i.intentId,
              intentHash: i.intentHash,
              expiresAt: i.expiresAt,
              status: "awaiting_approval",
            };
          } catch (e) {
            record("failed", { requestId, reason: "approvals_unavailable", detail: safeMessage(e) });
            return reply.code(503).send(pe("approvals_unavailable", {}, requestId));
          }
        }
        if (++quotesSinceSweep >= 100) {
          quotesSinceSweep = 0;
          sweep(); // opportunistic, bounded (sweepBatch rows)
        }
        const requirement: PaymentRequirement = {
          scheme: "proofmeter-policyvault-v1",
          description: `Demo market data for ${symbol} (deterministic fixture)`,
          resource,
          chainId: o.cfg.chainId,
          token: { address: o.cfg.token, decimals: o.cfg.tokenDecimals, symbol: "tUSD8" },
          vault: quoteVault,
          serviceId: o.serviceId,
          serviceVersion: Number(version),
          amountRaw: price.toString(),
          payee,
          requestId,
          method: {
            contract: quoteVault,
            function: PAY_FUNCTION,
            args: {
              serviceId: o.serviceId,
              requestId,
              expectedPrice: price.toString(),
              expectedServiceVersion: Number(version),
              attestation: "zero (tier 0)",
              signature: "0x",
            },
          },
          retry: { headers: { requestId: PAYMENT_HEADERS.requestId, txHash: PAYMENT_HEADERS.txHash } },
          issuedAt,
        };
        return reply.code(402).send({
          error: "payment_required",
          flow: "x402-style",
          requirement,
          ...(approval ? { approval } : {}),
        });
      }

      // ---- 2. payment proof supplied: verify on-chain before serving anything
      if (!isTxHash(ridHeader) || !isTxHash(txHeader))
        return reply.code(400).send(pe("invalid_payment_headers"));
      const requestId = ridHeader;
      const txHash = txHeader;
      const quote = store.get(requestId);
      if (!quote) {
        record("blocked", { requestId, txHash, reason: "unknown_request_id" });
        return reply.code(400).send(pe("unknown_request_id"));
      }
      if (quote.resource !== resource) {
        record("blocked", { requestId, txHash, reason: "request_id_bound_to_other_resource" });
        return reply.code(409).send(pe("request_id_bound_to_other_resource"));
      }
      if (quote.status === "delivered") {
        if (quote.txHash === txHash.toLowerCase() && quote.responseJson) {
          reply.header("x-proofmeter-idempotent-replay", "true");
          return reply.code(200).send(JSON.parse(quote.responseJson));
        }
        record("blocked", { requestId, txHash, reason: "request_id_already_claimed" });
        return reply.code(409).send(pe("request_id_already_claimed"));
      }
      const otherQuote = store.byTx(txHash);
      if (otherQuote && otherQuote.requestId !== quote.requestId) {
        record("blocked", { requestId, txHash, reason: "tx_already_claimed" });
        return reply.code(409).send(pe("tx_already_claimed"));
      }

      // Multi-tenant: everything below is verified against the QUOTE's vault (never a header at claim time).
      if (o.multiVault) {
        if (!quote.vault || !quote.session) {
          record("blocked", { requestId, txHash, reason: "quote_not_tenant_bound" });
          return reply.code(400).send(pe("quote_not_tenant_bound"));
        }
        const qv = getAddress(quote.vault);
        const qs = getAddress(quote.session);
        const mv = o.multiVault;
        const vaultOk = registryCheck(() => mv.isRegisteredVault(qv));
        const active = vaultOk === true ? registryCheck(() => mv.isActiveSession(qv, qs)) : vaultOk;
        if (active === "unavailable") {
          // NOT a refusal: the payment may already be on chain. 503 lets the agent retry the same claim
          // (same requestId + txHash) once the registry is readable; nothing is recorded as delivered.
          record("blocked", { requestId, txHash, reason: "registry_unavailable", session: qs });
          return reply.code(503).send(pe("registry_unavailable", {}, requestId, txHash));
        }
        if (!active) {
          record("blocked", { requestId, txHash, reason: "tenant_session_inactive", session: qs });
          return reply.code(403).send(pe("tenant_session_inactive", {}, requestId, txHash));
        }
        if (o.requireApproval && o.approvals) {
          // P1 backstop: delivered only for a payment whose Owner approval was consumed before signing, and
          // whose intent still recomputes from THIS Provider's quote (not from anything the client sent).
          let a: IntentView | undefined;
          try {
            a = o.approvals.byRequestId(requestId);
          } catch {
            record("blocked", { requestId, txHash, reason: "approvals_unavailable", session: qs });
            return reply.code(503).send(pe("approvals_unavailable", {}, requestId, txHash));
          }
          const bound =
            a !== undefined &&
            a.status === "consumed" &&
            intentViewIsConsistent(a) &&
            isAddressEqual(a.session as Address, qs) &&
            a.quoteHash.toLowerCase() ===
              quoteHash({
                chainId: o.cfg.chainId,
                token: o.cfg.token,
                vault: qv,
                serviceId: quote.serviceId as Hex,
                serviceVersion: quote.serviceVersion,
                amountRaw: quote.amountRaw,
                payee: quote.payee as Address,
                requestId: requestId as Hex,
                resource: quote.resource,
                issuedAt: quote.issuedAt,
              }).toLowerCase();
          if (!bound) {
            record("blocked", { requestId, txHash, reason: "approval_not_consumed", session: qs });
            return reply.code(403).send(pe("approval_not_consumed", {}, requestId, txHash));
          }
        }
      } else if (quote.vault || quote.session) {
        // P3: a tenant-bound quote (e.g. from a store shared with a multi-tenant run) is never settled here.
        record("blocked", { requestId, txHash, reason: "tenant_bound_quote_unsupported" });
        return reply.code(409).send(pe("tenant_bound_quote_unsupported", {}, requestId, txHash));
      }
      // The same on-chain verifier: answered by the RPC deadline (-> verification_unavailable, retryable),
      // while the request's permit is held until the verification really settles.
      const verifyPayment = (...a: Parameters<typeof verifyPaymentOnChain>) =>
        rpc(req, verifyPaymentOnChain(...a));
      const qcfg: NetworkConfig = quote.vault ? { ...o.cfg, vault: getAddress(quote.vault) } : o.cfg;
      let v: Awaited<ReturnType<typeof verifyPayment>>;
      try {
        v = await verifyPayment(
          o.publicClient,
          qcfg,
          {
            requestId,
            serviceId: quote.serviceId as Hex,
            amountRaw: BigInt(quote.amountRaw),
            serviceVersion: quote.serviceVersion,
            payee: quote.payee as Address,
          },
          txHash,
          { minConfirmations: o.minConfirmations ?? 1 },
        );
      } catch (e) {
        record("failed", { requestId, txHash, reason: "rpc_error", detail: safeMessage(e) });
        return reply.code(502).send(pe("verification_unavailable"));
      }
      if (v.status === "pending") {
        record("pending", { requestId, txHash, reason: "payment_not_confirmed" });
        return reply.code(402).send(pe("payment_not_confirmed", { checks: v.checks }, requestId, txHash));
      }
      if (v.status !== "verified") {
        const failed = v.checks.filter((c) => !c.ok).map((c) => c.id);
        // The client claims this tx pays this quote; the chain says otherwise (a confirmed conflict).
        safeRecord(
          o.disagreements,
          {
            type: "agent_claim_vs_chain",
            correlationId: requestId,
            requestId,
            txHash,
            chainId: qcfg.chainId,
            vault: qcfg.vault,
            recordedBy: "provider-api",
            sources: [
              // The claimant is an unauthenticated HTTP client: never attribute it to the transaction sender.
              { role: "expected", kind: "agent", identity: "http-claimant:unauthenticated" },
              { role: "observed", kind: "rpc", identity: sourceIdentity(qcfg.rpcUrl) },
            ],
            fields: v.checks
              .filter((c) => !c.ok)
              .map((c) => ({ field: c.id, expected: expectedFor(c.id, quote), observed: c.detail })),
            reasonCode: "payment_verification_failed",
            evidenceRefs: [`tx:${txHash}`, ...failed.map((f) => `check:${f}`)],
          },
          ledgerError,
        );
        record("blocked", {
          requestId,
          txHash,
          reason: failed[0] ?? "verification_failed",
          detail: failed.join(","),
          ...(v.txSender ? { session: v.txSender } : {}),
        });
        return reply
          .code(402)
          .send(
            pe("payment_verification_failed", { failedChecks: failed, checks: v.checks }, requestId, txHash),
          );
      }

      // A real, confirmed on-chain payment for THIS quote exists: never purge it (recovery, H5 holds).
      store.markPaymentSeen(requestId, nowIso());

      // Multi-tenant: the Receipt must be paid by the session this quote was issued to.
      if (quote.session && !(v.receipt && isAddressEqual(v.receipt.session, quote.session as Address))) {
        record("blocked", {
          requestId,
          txHash,
          reason: "session_binding",
          ...(v.txSender ? { session: v.txSender } : {}),
        });
        return reply
          .code(402)
          .send(pe("payment_verification_failed", { failedChecks: ["session_binding"] }, requestId, txHash));
      }

      // ---- 3. H5: explorer cross-verification, then an RPC recheck of the canonical block, BEFORE delivery.
      // Pending keeps the quote issued (same requestId/txHash, nothing settled); disagreement fails closed.
      let settlementEvidence: SettlementEvidence;
      if (o.explorer) {
        const x = await crossVerifyWithExplorer(o.explorer, qcfg, v);
        if (x.outcome === "pending") {
          record("pending", { requestId, txHash, reason: "settlement_evidence_pending", detail: x.reason });
          return reply.code(402).send(pe("settlement_evidence_pending", { explorer: x }, requestId, txHash));
        }
        if (x.outcome !== "agree") {
          // Only a CONFIRMED mismatch is a disagreement (safeRecord classifies x.reason). Malformed or
          // misconfigured explorer evidence fails closed too, but it is a broken source, not an observation.
          safeRecord(
            o.disagreements,
            {
              type: "rpc_vs_explorer",
              correlationId: requestId,
              requestId,
              txHash,
              chainId: qcfg.chainId,
              vault: qcfg.vault,
              recordedBy: "provider-api",
              sources: [
                { role: "expected", kind: "rpc", identity: sourceIdentity(qcfg.rpcUrl) },
                { role: "observed", kind: "explorer", identity: x.origin },
              ],
              fields:
                x.fields ??
                x.mismatches.map((f) => ({ field: f, expected: "rpc", observed: "explorer differs" })),
              reasonCode: x.reason,
              evidenceRefs: [
                `tx:${txHash}`,
                `explorer:${x.origin}`,
                `block:${x.blockNumber ?? "?"}:${x.blockHash ?? "?"}`,
              ],
            },
            ledgerError,
          );
          record("failed", {
            requestId,
            txHash,
            reason: "settlement_evidence_disagreement",
            detail: [x.reason, ...x.mismatches].join(","),
          });
          return reply
            .code(409)
            .send(pe("settlement_evidence_disagreement", { explorer: x }, requestId, txHash));
        }
        // Verification spanned several reads: re-read the ORIGINAL transaction's receipt AND the canonical block
        // at the verified height. Both must still identify the same transaction and block; anything missing or
        // changed stays pending (the quote stays issued; nothing is delivered and nothing is paid again).
        const recheck = await canonicalRecheck(o.publicClient, txHash, v);
        if (recheck !== "same") {
          record("pending", { requestId, txHash, reason: "settlement_evidence_pending", detail: recheck });
          return reply
            .code(402)
            .send(
              pe(
                "settlement_evidence_pending",
                { explorer: { ...x, outcome: "pending", reason: recheck } },
                requestId,
                txHash,
              ),
            );
        }
        settlementEvidence = {
          schema: SETTLEMENT_EVIDENCE_SCHEMA,
          rpc: {
            blockNumber: String(v.blockNumber),
            blockHash: String(v.blockHash),
            recheckedBeforeDelivery: true,
          },
          explorer: {
            status: "agree",
            origin: x.origin,
            adapter: x.adapter,
            checkedAt: x.checkedAt,
            comparedFields: [...EXPLORER_COMPARED_FIELDS],
            chainIdentity: "not_independently_verified",
            chainIdentityNote: EXPLORER_CHAIN_IDENTITY_NOTE,
          },
          interpretation: SETTLEMENT_EVIDENCE_INTERPRETATION,
        };
      } else {
        settlementEvidence = {
          schema: SETTLEMENT_EVIDENCE_SCHEMA,
          rpc: {
            blockNumber: String(v.blockNumber),
            blockHash: String(v.blockHash),
            recheckedBeforeDelivery: false,
          },
          explorer: { status: "not_configured" },
          interpretation: "RPC-only verification: no explorer is configured for this (non-Aevum) deployment.",
        };
      }

      const includePromptInjection =
        o.demoPromptInjection === true &&
        (!o.demoPromptInjectionSession ||
          (v.txSender !== undefined && isAddressEqual(v.txSender, o.demoPromptInjectionSession)));
      const data = {
        resource,
        ...marketDataFixture(symbol, { includePromptInjection }),
      };
      const deliveredAt = nowIso();
      const claim: Check = {
        id: "request_id_unclaimed",
        ok: true,
        detail: "requestId was issued for this resource and had not been settled by any other transaction",
      };
      const audit = buildAudit(
        qcfg,
        v,
        [claim],
        {
          recordedBy: "provider-api",
          resource,
          quoteIssuedAt: quote.issuedAt,
          deliveredAt,
          contentSha256: sha256(toBytes(JSON.stringify(data))),
          contentType: "application/json",
        },
        settlementEvidence,
      );
      const response: DeliveryResponse = { data, audit };
      if (!store.markDelivered(requestId, txHash, deliveredAt, JSON.stringify(response))) {
        const again = store.get(requestId);
        if (again?.status === "delivered" && again.txHash === txHash.toLowerCase() && again.responseJson)
          return reply.code(200).send(JSON.parse(again.responseJson));
        return reply.code(409).send(pe("request_id_already_claimed"));
      }
      record("success", { requestId, txHash, session: audit.session });
      return reply.code(200).send(response);
    },
  );

  return app;
}

/**
 * Pre-delivery canonical recheck (H5). Returns "same" only if the original transaction's receipt is still
 * successful in the verified block (same tx hash, number and hash) AND the RPC's canonical block at that
 * height has that same hash. Read errors are reported as unavailable, never as success.
 */
async function canonicalRecheck(
  c: PublicClient,
  txHash: Hex,
  v: { blockNumber?: bigint; blockHash?: Hex },
): Promise<
  | "same"
  | "rpc_receipt_unavailable"
  | "rpc_receipt_changed"
  | "rpc_canonical_block_unavailable"
  | "rpc_canonical_block_changed"
> {
  if (v.blockNumber === undefined || !v.blockHash) return "rpc_receipt_changed";
  const want = v.blockHash.toLowerCase();
  let rc: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    rc = await c.getTransactionReceipt({ hash: txHash });
  } catch {
    return "rpc_receipt_unavailable";
  }
  if (
    rc.status !== "success" ||
    rc.transactionHash.toLowerCase() !== txHash.toLowerCase() ||
    rc.blockNumber !== v.blockNumber ||
    rc.blockHash.toLowerCase() !== want
  )
    return "rpc_receipt_changed";
  let block: Awaited<ReturnType<PublicClient["getBlock"]>>;
  try {
    block = await c.getBlock({ blockNumber: v.blockNumber });
  } catch {
    return "rpc_canonical_block_unavailable";
  }
  if (block.number !== v.blockNumber || !block.hash || block.hash.toLowerCase() !== want)
    return "rpc_canonical_block_changed";
  return "same";
}

/** What the quote expected for a failed verification check (for disagreement field evidence). */
function expectedFor(
  id: string,
  q: { amountRaw: string; serviceId: string; serviceVersion: number; payee: string; requestId: string },
): string {
  switch (id) {
    case "amount":
      return q.amountRaw;
    case "service_id":
      return q.serviceId;
    case "service_version":
      return String(q.serviceVersion);
    case "payee":
      return q.payee;
    case "request_id":
      return q.requestId;
    case "tx_confirmed_success":
      return "success";
    default:
      return "pass";
  }
}
