/** P1 Owner approval panel: exact fields shown, approve names the displayed intentHash, unsafe intents not approvable. */
import { type IntentView, intentHash, quoteHash } from "@proofmeter/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { approvalBlockedReason, decideIntent, IntentCard } from "../src/tenant/PaymentApprovals.js";
import type { TenantApi } from "../src/tenant/tenantApi.js";

const q = {
  chainId: 44005,
  token: "0x00000000000000000000000000000000000000aA",
  vault: "0x1B4ecd08476f2CD15Fea2686255556C35e47D249",
  serviceId: `0x${"11".repeat(32)}`,
  serviceVersion: 1,
  amountRaw: "10000",
  payee: "0x00000000000000000000000000000000000000bB",
  requestId: `0x${"22".repeat(32)}`,
  resource: "/v1/market-data/ETH",
  issuedAt: "2026-12-05T00:00:00.000Z",
} as const;
const session = "0xEbE5ce4C139262CC6743cF0ed686744d9EDAC33F";
const qh = quoteHash(q as never);
const intent: IntentView = {
  ...q,
  intentId: "i-1",
  status: "awaiting_approval",
  session,
  quoteHash: qh,
  intentHash: intentHash({
    ...(q as unknown as Parameters<typeof quoteHash>[0]),
    session,
    quoteHash: qh,
    expiresAt: 2_000,
  }),
  createdAt: 1_100,
  expiresAt: 2_000,
  decidedAt: null,
  consumedAt: null,
};

describe("payment approvals panel", () => {
  it("shows the exact amount, payee, requestId and hash, with Approve/Reject", () => {
    const html = renderToStaticMarkup(
      <IntentCard intent={intent} nowSec={1_500} busy={false} onDecide={() => {}} />,
    );
    for (const s of [
      "0.010000 tUSD8",
      q.payee,
      q.requestId,
      intent.intentHash,
      q.resource,
      "Approve this exact payment",
      "Reject",
    ])
      expect(html).toContain(s);
  });
  it("approve posts the displayed intentHash to the Owner route", async () => {
    const post = vi.fn(async () => ({ intent: { ...intent, status: "approved" } }));
    const api = { get: vi.fn(), post } as unknown as TenantApi;
    expect((await decideIntent(api, intent, "approve")).status).toBe("approved");
    expect(post).toHaveBeenCalledWith("/api/approvals/i-1/approve", { intentHash: intent.intentHash });
  });
  it("expired, decided or inconsistent intents cannot be approved from the page", () => {
    expect(approvalBlockedReason(intent, 1_500)).toBeUndefined();
    expect(approvalBlockedReason(intent, 2_000)).toBe("expired");
    expect(approvalBlockedReason({ ...intent, status: "approved" }, 1_500)).toBe("already approved");
    const tampered = { ...intent, amountRaw: "99999" };
    expect(approvalBlockedReason(tampered, 1_500)).toMatch(/do not approve/);
    const html = renderToStaticMarkup(
      <IntentCard intent={tampered} nowSec={1_500} busy={false} onDecide={() => {}} />,
    );
    expect(html).not.toContain("Approve this exact payment");
  });
});
