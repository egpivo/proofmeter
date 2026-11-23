import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { safeMessage } from "@proofmeter/shared";
import { z } from "zod";
import { PaymentRefused, type ProofMeterAgent } from "./agent.js";

const json = (v: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2),
    },
  ],
});
const fail = (e: unknown) => ({
  isError: true,
  content: [
    {
      type: "text" as const,
      text: JSON.stringify(
        e instanceof PaymentRefused
          ? {
              blocked: true,
              reason: e.reason,
              stage: e.stage,
              message: e.message,
              ...(e.meter
                ? {
                    accumulator: e.meter.accumulatorRaw,
                    velocityCap: e.meter.velocityCapRaw,
                    halfLifeSec: e.meter.halfLifeSec,
                    estimatedRetryAfterSec: e.meter.estimatedRetryAfterSec,
                    estimatedRetryAfterIsEstimate: true,
                    remainingSessionBudget: e.meter.remainingSessionBudgetRaw,
                    remainingOwnerBudget: e.meter.remainingOwnerBudgetRaw,
                    forAmountRaw: e.meter.forAmountRaw,
                    estimateNote: e.meter.estimateNote,
                  }
                : {}),
            }
          : { blocked: true, reason: "error", message: safeMessage(e) },
      ),
    },
  ],
});

/** Registers exactly the four ProofMeter tools. Outputs never contain key material. */
export function createMcpServer(agent: ProofMeterAgent): McpServer {
  const server = new McpServer({ name: "proofmeter", version: "0.3.0" });

  server.registerTool(
    "list_services",
    {
      title: "List paid services",
      description:
        "Active services registered in the ProofMeter ServiceRegistry, with price, version and payee.",
      inputSchema: {},
    },
    async () => {
      try {
        return json(await agent.listServices());
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_budget",
    {
      title: "Get budget",
      description:
        "Shared Owner budget (vault balance, owner cap/spent/remaining, decaying velocity accumulator) and this runtime's own session limits, plus a `meter` block (accumulator, velocityCap, estimatedRetryAfterSec [derived estimate], remainingSessionBudget, remainingOwnerBudget) so the agent can check before paying.",
      inputSchema: {
        amountRaw: z
          .string()
          .regex(/^[0-9]+$/)
          .optional()
          .describe("Payment size for estimatedRetryAfterSec (defaults to this session's perTxCap)"),
      },
    },
    async ({ amountRaw }) => {
      try {
        return json(await agent.getBudget(amountRaw ? BigInt(amountRaw) : undefined));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "pay_and_call",
    {
      title: "Pay and call a paid resource",
      description:
        "Requests a resource, validates the HTTP 402 payment requirement, checks session/allowlist/budget, simulates and submits PolicyVault.pay with this runtime's session key, then claims the resource and returns it with a verified audit JSON. Fails closed on any mismatch.",
      inputSchema: {
        resource: z
          .string()
          .regex(/^\/[A-Za-z0-9/_-]{1,200}$/)
          .describe("Provider path, e.g. /v1/market-data/ETH"),
        maxAmountRaw: z
          .string()
          .regex(/^[0-9]+$/)
          .optional()
          .describe("Refuse to pay more than this many raw token units"),
      },
    },
    async ({ resource, maxAmountRaw }) => {
      try {
        return json(await agent.payAndCall(resource, maxAmountRaw ? BigInt(maxAmountRaw) : undefined));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_receipts",
    {
      title: "Get verified receipts",
      description:
        "Audit JSON for this runtime's previous payments, each re-verified against the chain (verified / rejected / pending).",
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    },
    async ({ limit }) => {
      try {
        return json(await agent.getReceipts(limit ?? 20));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
