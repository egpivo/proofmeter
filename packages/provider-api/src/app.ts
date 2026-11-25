import {
  type AuditRecord,
  buildAudit,
  buildOutcome,
  type Check,
  type NetworkConfig,
  newRequestId,
  PAY_FUNCTION,
  PAYMENT_HEADERS,
  type PaymentRequirement,
  safeMessage,
  serviceRegistryAbi,
  type TelemetrySink,
  type TransactionState,
  verifyPayment,
} from "@proofmeter/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { type Address, type Hex, isHex, type PublicClient, sha256, toBytes } from "viem";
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
}

const SYMBOL = /^[A-Z]{1,10}$/;
const isTxHash = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const nowIso = () => new Date().toISOString();

/** Provider error body: legacy `error` field plus the shared outcome envelope (Issue #13 §4). */
function pe(code: string, extra: Record<string, unknown> = {}, requestId?: string, txHash?: string) {
  const state: TransactionState =
    code === "payment_not_confirmed" || code === "verification_unavailable" ? "pending" : "rejected";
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

  app.get("/health", async () => ({ ok: true, chainId: o.cfg.chainId, vault: o.cfg.vault }));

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

    const data = { resource, ...marketDataFixture(symbol) };
    const deliveredAt = nowIso();
    const claim: Check = {
      id: "request_id_unclaimed",
      ok: true,
      detail: "requestId was issued for this resource and had not been settled by any other transaction",
    };
    const audit = buildAudit(o.cfg, v, [claim], {
      recordedBy: "provider-api",
      resource,
      quoteIssuedAt: quote.issuedAt,
      deliveredAt,
      contentSha256: sha256(toBytes(JSON.stringify(data))),
      contentType: "application/json",
    });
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
