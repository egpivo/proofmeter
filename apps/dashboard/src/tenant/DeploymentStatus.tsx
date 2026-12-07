import { getAddress, type Hex } from "viem";
import { Button } from "../components/ui/button";
import type { DeploymentProgress, WatcherView } from "./finality.js";

const STATE_TEXT: Record<DeploymentProgress["state"], string> = {
  submitted: "Deployment submitted. Waiting for it to be included in a block.",
  reverted: "The deployment transaction reverted on chain.",
  confirmed: "Deployment confirmed. Waiting for 12 confirmations.",
  awaiting_finality:
    "Awaiting finality. Your vault is registered once the chain finalizes its deployment block.",
  finality_delayed:
    "Finality delayed. The chain has not advanced its finalized block for a while. Nothing is wrong with your deployment; registration continues automatically once finality resumes.",
  ready: "Ready for registration. Verifying and registering your vault…",
};

export function deploymentHeadline(v: WatcherView | undefined): string {
  if (v?.registered) return "Registered.";
  if (v?.error) return `Registration refused: ${v.error}`;
  if (v?.rpcUnavailable)
    return "RPC temporarily unavailable. Your deployment is not affected; checking again shortly.";
  if (!v?.progress) return "Checking your deployment…";
  return STATE_TEXT[v.progress.state];
}

const age = (s: number) =>
  s < 120 ? `${s} s` : s < 7200 ? `${Math.floor(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
const n = (b: bigint | undefined) => (b === undefined ? "—" : b.toLocaleString("en-US"));

/** Long hashes and timestamps wrap instead of being clipped on narrow screens. */
const WRAP = { overflowWrap: "anywhere", whiteSpace: "normal" } as const;

/** Read-only status of the submitted deployment. It never offers to deploy again. */
export function DeploymentStatus(props: {
  txHash: Hex;
  view: WatcherView | undefined;
  onRefresh: () => void;
}) {
  const { view } = props;
  const p = view?.progress;
  const ref = p?.finalityTag === "safe" ? p.safe : p?.finalized;
  return (
    <div className="card" data-testid="deployment-status">
      <h3>Deployment status</h3>
      <p className={view?.error || p?.state === "reverted" ? "err" : undefined}>{deploymentHeadline(view)}</p>
      <table style={{ display: "table", tableLayout: "fixed", width: "100%" }}>
        <colgroup>
          <col style={{ width: "9.5em" }} />
          <col />
        </colgroup>
        <tbody>
          <tr>
            <th>Transaction</th>
            <td style={WRAP}>
              <code>{props.txHash}</code>
            </td>
          </tr>
          {p?.contract && (
            <tr>
              <th>Contract</th>
              <td style={WRAP}>
                <code>{getAddress(p.contract)}</code>
              </td>
            </tr>
          )}
          <tr>
            <th>Deployment block</th>
            <td style={WRAP}>{n(p?.deployBlock)}</td>
          </tr>
          <tr>
            <th>Current head</th>
            <td style={WRAP}>{n(p?.head)}</td>
          </tr>
          <tr>
            <th>Safe block</th>
            <td style={WRAP}>{n(p?.safe?.number)}</td>
          </tr>
          <tr>
            <th>Finalized block</th>
            <td style={WRAP}>{n(p?.finalized?.number)}</td>
          </tr>
          <tr>
            <th>Remaining blocks</th>
            <td style={WRAP}>{n(p?.remaining)}</td>
          </tr>
          <tr>
            <th>Finality reference</th>
            <td style={WRAP}>
              {ref && p?.finalityAgeSec !== undefined
                ? `${p.finalityTag} block from ${new Date(ref.timestamp * 1000).toISOString()} (${age(p.finalityAgeSec)} ago)`
                : "—"}
            </td>
          </tr>
          <tr>
            <th>Registration</th>
            <td style={WRAP}>
              {view?.registered ? "registered" : view?.error ? "refused" : "not yet registered"}
            </td>
          </tr>
        </tbody>
      </table>
      <p className="muted">
        Checked automatically every 30–60 seconds; you can close this page and come back later. Do not deploy
        again.
      </p>
      <Button variant="outline" type="button" onClick={props.onRefresh}>
        Check now
      </Button>
    </div>
  );
}
