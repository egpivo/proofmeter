import { AEVUM_TESTNET, type IntentView, intentViewIsConsistent } from "@proofmeter/shared";
import { useCallback, useEffect, useState } from "react";
import { formatTime, formatUnits } from "../format.js";
import { type TenantApi, TenantApiError } from "./tenantApi.js";

/**
 * P1 Owner approval. Lists the payment intents of the Owner's own vault (created server-side from the
 * Provider's quote when the agent asked to pay) and lets the authenticated Owner approve or reject the EXACT
 * payment shown. The approval names the displayed intentHash, so a changed intent cannot be approved. Before
 * offering Approve, the page recomputes both hashes from the displayed fields itself.
 */
export type ApprovalAction = "approve" | "reject";

/** Whether the Owner may act on an intent right now, and why not. */
export function approvalBlockedReason(i: IntentView, nowSec: number): string | undefined {
  if (i.status !== "awaiting_approval") return `already ${i.status.replace("_", " ")}`;
  if (i.expiresAt <= nowSec) return "expired";
  if (!intentViewIsConsistent(i)) return "the displayed fields do not match the intent hash; do not approve";
  return undefined;
}

export async function decideIntent(
  api: TenantApi,
  i: IntentView,
  action: ApprovalAction,
): Promise<IntentView> {
  const r = await api.post<{ intent: IntentView }>(
    `/api/approvals/${encodeURIComponent(i.intentId)}/${action}`,
    {
      intentHash: i.intentHash,
    },
  );
  return r.intent;
}

const DECIMALS = AEVUM_TESTNET.tokenDecimals; // tUSD8 on Aevum (pinned deployment)

export function IntentCard(props: {
  intent: IntentView;
  nowSec: number;
  busy: boolean;
  onDecide: (a: ApprovalAction) => void;
}) {
  const { intent: i, nowSec } = props;
  const blocked = approvalBlockedReason(i, nowSec);
  return (
    <div className="card" data-testid="intent">
      <dl>
        <dt>Amount</dt>
        <dd>
          <strong>{formatUnits(i.amountRaw, DECIMALS)} tUSD8</strong>{" "}
          <span className="muted">({i.amountRaw} raw)</span>
        </dd>
        <dt>Recipient (payee)</dt>
        <dd>
          <code>{i.payee}</code>
        </dd>
        <dt>Resource</dt>
        <dd>
          <code>{i.resource}</code>
        </dd>
        <dt>Service</dt>
        <dd>
          <code>{i.serviceId}</code> v{i.serviceVersion}
        </dd>
        <dt>From vault / session</dt>
        <dd>
          <code>{i.vault}</code> / <code>{i.session}</code>
        </dd>
        <dt>Request ID</dt>
        <dd>
          <code>{i.requestId}</code>
        </dd>
        <dt>Chain / token</dt>
        <dd>
          {i.chainId} / <code>{i.token}</code>
        </dd>
        <dt>Expires</dt>
        <dd>{formatTime(i.expiresAt)}</dd>
        <dt>Intent hash</dt>
        <dd>
          <code>{i.intentHash}</code>
        </dd>
        <dt>Status</dt>
        <dd data-testid="intent-status">{i.status}</dd>
      </dl>
      {blocked ? (
        <p className="muted">{blocked}</p>
      ) : (
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={props.busy}
            onClick={() => props.onDecide("approve")}
          >
            Approve this exact payment
          </button>
          <button
            type="button"
            className="danger"
            disabled={props.busy}
            onClick={() => props.onDecide("reject")}
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

export function PaymentApprovals(props: { api: TenantApi; pollMs?: number }) {
  const { api } = props;
  const [intents, setIntents] = useState<IntentView[]>();
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const load = useCallback(() => {
    api
      .get<{ intents: IntentView[] }>("/api/approvals")
      .then((r) => {
        setIntents(r.intents);
        setNowSec(Math.floor(Date.now() / 1000));
      })
      .catch((e) => setErr(e instanceof TenantApiError ? e.code : String(e)));
  }, [api]);
  useEffect(() => {
    load();
    const t = setInterval(load, props.pollMs ?? 10_000);
    return () => clearInterval(t);
  }, [load, props.pollMs]);
  const waiting = (intents ?? []).filter((i) => i.status === "awaiting_approval");
  const recent = (intents ?? []).filter((i) => i.status !== "awaiting_approval").slice(0, 5);
  const decide = (i: IntentView, a: ApprovalAction) => {
    setBusy(i.intentId);
    setErr(undefined);
    decideIntent(api, i, a)
      .catch((e) => setErr(e instanceof TenantApiError ? e.code : String(e)))
      .finally(() => {
        setBusy(undefined);
        load();
      });
  };
  return (
    <section className="panel" data-testid="payment-approvals">
      <h2>Payment approvals</h2>
      <p className="muted">
        When this deployment requires Owner approval, a payment waits here until you approve it; otherwise
        agents pay on their own within your on-chain limits. Each approval can be used once, for this amount,
        recipient and request only.
      </p>
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
      {intents === undefined ? (
        <p>Loading…</p>
      ) : waiting.length === 0 ? (
        <p>No payment is waiting for your approval.</p>
      ) : (
        waiting.map((i) => (
          <IntentCard
            key={i.intentId}
            intent={i}
            nowSec={nowSec}
            busy={busy === i.intentId}
            onDecide={(a) => decide(i, a)}
          />
        ))
      )}
      {recent.length > 0 && (
        <details>
          <summary>Recent decisions</summary>
          <ul>
            {recent.map((i) => (
              <li key={i.intentId}>
                {formatUnits(i.amountRaw, DECIMALS)} tUSD8 · <code>{i.resource}</code> · {i.status}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
