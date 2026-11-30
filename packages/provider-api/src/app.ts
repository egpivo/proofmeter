import {
  AEVUM_CHAIN_ID,
  type AuditRecord,
  buildAudit,
  buildOutcome,
  type Check,
  crossVerifyWithExplorer,
  type DisagreementSink,
  EXPLORER_CHAIN_IDENTITY_NOTE,
  EXPLORER_COMPARED_FIELDS,
  type NetworkConfig,
  newRequestId,
  PAY_FUNCTION,
  PAYMENT_HEADERS,
  type PaymentRequirement,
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
  verifyPayment,
} from "@proofmeter/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { type Address, type Hex, isAddressEqual, isHex, type PublicClient, sha256, toBytes } from "viem";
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
}

const SYMBOL = /^[A-Z]{1,10}$/;
const isTxHash = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const nowIso = () => new Date().toISOString();

/** Provider error body: legacy `error` field plus the shared outcome envelope (Issue #13 §4). */
function pe(code: string, extra: Record<string, unknown> = {}, requestId?: string, txHash?: string) {
  const state: TransactionState =
    code === "payment_not_confirmed" ||
    code === "verification_unavailable" ||
    code === "settlement_evidence_pending"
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

export function buildProviderApp(o: ProviderOptions): FastifyInstance {
  if (o.cfg.chainId === AEVUM_CHAIN_ID && !o.explorer)
    throw new Error("Aevum requires an explorer for H5 settlement cross-verification (no RPC-only fallback)");
  const app = Fastify({ logger: o.logger ?? false });
  const store = new QuoteStore(o.dbPath);
  app.addHook("onClose", async () => store.close());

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

  app.get<{ Params: { symbol: string } }>("/v1/market-data/:symbol", async (req, reply) => {
    const symbol = req.params.symbol.toUpperCase();
    if (!SYMBOL.test(symbol)) return reply.code(400).send(pe("invalid_symbol"));
    const resource = `/v1/market-data/${symbol}`;
    const ridHeader = req.headers[PAYMENT_HEADERS.requestId];
    const txHeader = req.headers[PAYMENT_HEADERS.txHash];

    // ---- 1. no payment proof: quote and answer HTTP 402
    if (ridHeader === undefined && txHeader === undefined) {
      const [provider, payee, price, version, active] = await o.publicClient.readContract({
        address: o.cfg.registry,
        abi: serviceRegistryAbi,
        functionName: "getService",
        args: [o.serviceId],
      });
      if (provider === "0x0000000000000000000000000000000000000000" || !active)
        return reply.code(503).send(pe("service_unavailable"));
      const requestId = newRequestId();
      const issuedAt = nowIso();
      store.insert({
        requestId,
        resource,
        serviceId: o.serviceId,
        amountRaw: price.toString(),
        serviceVersion: Number(version),
        payee,
        issuedAt,
      });
      const requirement: PaymentRequirement = {
        scheme: "proofmeter-policyvault-v1",
        description: `Demo market data for ${symbol} (deterministic fixture)`,
        resource,
        chainId: o.cfg.chainId,
        token: { address: o.cfg.token, decimals: o.cfg.tokenDecimals, symbol: "tUSD8" },
        vault: o.cfg.vault,
        serviceId: o.serviceId,
        serviceVersion: Number(version),
        amountRaw: price.toString(),
        payee,
        requestId,
        method: {
          contract: o.cfg.vault,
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
      return reply.code(402).send({ error: "payment_required", flow: "x402-style", requirement });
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

    let v: Awaited<ReturnType<typeof verifyPayment>>;
    try {
      v = await verifyPayment(
        o.publicClient,
        o.cfg,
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
          chainId: o.cfg.chainId,
          vault: o.cfg.vault,
          recordedBy: "provider-api",
          sources: [
            // The claimant is an unauthenticated HTTP client: never attribute it to the transaction sender.
            { role: "expected", kind: "agent", identity: "http-claimant:unauthenticated" },
            { role: "observed", kind: "rpc", identity: sourceIdentity(o.cfg.rpcUrl) },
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

    // ---- 3. H5: explorer cross-verification, then an RPC recheck of the canonical block, BEFORE delivery.
    // Pending keeps the quote issued (same requestId/txHash, nothing settled); disagreement fails closed.
    let settlementEvidence: SettlementEvidence;
    if (o.explorer) {
      const x = await crossVerifyWithExplorer(o.explorer, o.cfg, v);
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
            chainId: o.cfg.chainId,
            vault: o.cfg.vault,
            recordedBy: "provider-api",
            sources: [
              { role: "expected", kind: "rpc", identity: sourceIdentity(o.cfg.rpcUrl) },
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
      o.cfg,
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
  });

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
