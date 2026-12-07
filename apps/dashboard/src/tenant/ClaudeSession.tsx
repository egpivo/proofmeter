import { DEMO_SERVICE_ID, policyVaultAbi, requiresLegacyTx } from "@proofmeter/shared";
import { type ReactNode, useEffect, useState } from "react";
import {
  type Address,
  createPublicClient,
  custom,
  encodeFunctionData,
  formatEther,
  getAddress,
  type Hex,
  zeroAddress,
} from "viem";
import { Addr, Badge, Notice, Stepper, WalletMark } from "../ui.js";
import { guardedSend, type OwnerContext } from "./flow.js";
import { fmt6, type PlannedTx } from "./onboarding.js";
import { assertPinnedVault } from "./pinned.js";
import { type TenantApi, TenantApiError } from "./tenantApi.js";
import { connect, type Eip1193, ensureChain, injectedWallet, waitForReceipt } from "./wallet.js";

/**
 * Owner-facing setup of the hosted Claude session (Option B). The server generates and keeps the session key
 * and returns only its public address; the Owner's own wallet sends createSession with the Owner's own caps.
 * Every Tenant API call uses the signed-in Auth0 session (TenantApi); no token is ever shown or copied.
 */

/** Signer fee ceiling per payment (HOSTED_MAX_FEE_WEI default): used only for the gas guidance. */
export const HOSTED_FEE_CEILING_WEI = 2_000_000_000_000_000n;

export interface ClaudePlanInput {
  vault: Address;
  owner: Address;
  session: Address;
  perTxRaw: bigint;
  sessionCapRaw: bigint;
  /** Unix seconds. */
  expiry: number;
  services: Hex[];
  now: number;
}

/** Mirrors PolicyVault.createSession's checks (ZeroAddress, InvalidSessionConfig, InvalidExpiry, EmptyAllowlist). */
export function validateClaudePlan(p: ClaudePlanInput): string | undefined {
  const s = p.session.toLowerCase();
  if (s === zeroAddress) return "The session cannot be the zero address.";
  if (s === p.owner.toLowerCase()) return "The session must never be your Owner wallet.";
  if (s === p.vault.toLowerCase()) return "The session must differ from the vault.";
  if (p.perTxRaw <= 0n) return "Per-payment limit must be greater than 0.";
  if (p.sessionCapRaw < p.perTxRaw) return "Session cap must be at least the per-payment limit.";
  if (!Number.isInteger(p.expiry) || p.expiry <= p.now) return "Expiry must be in the future.";
  if (p.services.length === 0) return "Allow at least one service.";
  if (p.services.some((x) => /^0x0{64}$/.test(x))) return "A service id cannot be zero.";
  return undefined;
}

/** Parses the allowlist textarea: one bytes32 service id per line, duplicates removed. */
export function parseServices(raw: string): Hex[] | string {
  const out: Hex[] = [];
  for (const line of raw.split(/\s+/).filter(Boolean)) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(line)) return `Not a bytes32 service id: ${line}`;
    const v = line.toLowerCase() as Hex;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export function claudeCreateSessionTx(p: ClaudePlanInput): PlannedTx {
  const bad = validateClaudePlan(p);
  if (bad) throw new Error(bad);
  return {
    id: `createSession:${p.session.toLowerCase()}`,
    title: "Create the Claude payment session",
    to: p.vault,
    data: encodeFunctionData({
      abi: policyVaultAbi,
      functionName: "createSession",
      args: [p.session, p.perTxRaw, p.sessionCapRaw, p.expiry, p.services],
    }),
    details: [
      ["Call", "PolicyVault.createSession"],
      ["Session (Claude, hosted, public address)", p.session],
      ["Per-payment limit", fmt6(p.perTxRaw)],
      ["Session cap", fmt6(p.sessionCapRaw)],
      ["Expires", new Date(p.expiry * 1000).toISOString()],
      ["Allowed services", p.services.join(", ")],
    ],
  };
}

/** Gas guidance for the session address: how many payments its tQDAY covers at the signer's fee ceiling. */
export function gasGuidance(balanceWei: bigint, feeCeilingWei = HOSTED_FEE_CEILING_WEI) {
  const payments = balanceWei / feeCeilingWei;
  return { payments, funded: payments >= 1n };
}

/** Human text for the Tenant API codes this panel can receive. */
export function claudeErrorText(e: unknown): string {
  const code = e instanceof TenantApiError ? e.code : undefined;
  switch (code) {
    case "hosted_signer_disabled":
      return "Hosted Claude payments are not enabled on this deployment.";
    case "hosted_key_not_prepared":
      return "No prepared Claude key matches this address. Prepare a new one.";
    case "chain_mismatch":
      return "The server's chain does not match the key's chain (44005). Nothing was registered.";
    case "active_session_exists":
      return "A Claude session is already active. Revoke it before preparing another.";
    case "not_revoked_on_chain":
      return "The session is not yet revoked on chain. Send revokeSession from your Owner wallet first.";
    case "hosted_key_pending":
      return "A prepared Claude key already exists for your vault. It was loaded below; discard it explicitly to start over.";
    case "hosted_key_on_chain":
      return "This address was created on chain or holds gas. Discard was not performed.";
    case "deployment_unverified":
      return "Your vault's deployment failed re-verification; hosted sessions are paused.";
    case "session_not_created":
    case "session_revoked":
    case "session_expired":
    case "service_not_allowed":
      return `${code}: the on-chain session must exist, be active and allow the market-data service.`;
    default:
      return code ?? (e instanceof Error ? (e.message.split("\n")[0] ?? e.message) : String(e));
  }
}

/** GET /api/hosted-session/pending: the vault's prepared, unregistered key (public facts only). */
export interface PendingHosted {
  sessionAddress: string;
  chainId: number;
  onChain: {
    createdOnChain: boolean;
    revoked: boolean;
    expiry: number;
    authorized: boolean;
    nativeBalanceWei: string;
  };
}

/** Which step a resumed pending key continues at: an address already authorized on chain goes to gas/register. */
export function resumePhase(p: PendingHosted | null): Phase {
  if (!p) return { kind: "idle" };
  const session = getAddress(p.sessionAddress);
  return p.onChain.authorized
    ? { kind: "created", session, balanceWei: BigInt(p.onChain.nativeBalanceWei) }
    : { kind: "prepared", session };
}

/** The Owner's explicit confirmation text for discarding a key whose address is on chain or funded. */
export function onChainDiscardWarning(p: PendingHosted["onChain"]): string {
  const parts: string[] = [];
  if (p.authorized)
    parts.push("it is an ACTIVE session on chain: revoke it from your Owner wallet as well (revokeSession)");
  else if (p.createdOnChain) parts.push("it was created on chain");
  if (p.nativeBalanceWei !== "0")
    parts.push(
      `it holds ${formatEther(BigInt(p.nativeBalanceWei))} tQDAY that cannot be recovered afterwards`,
    );
  return `Discard anyway? The key is deleted on the server, and ${parts.join("; ")}.`;
}

export interface RevokeOutcome {
  session: string;
  revokedOnChain: boolean;
  revokedAt: number | null;
  runtime?: string;
  hostedKey?: "deleted" | "already_deleted" | "none";
}

export function RevokeOutcomeCard(props: { r: RevokeOutcome }) {
  const { r } = props;
  const key = r.hostedKey ?? "none";
  return (
    <section className="panel" data-testid="revoke-outcome" aria-live="polite">
      <h3 style={{ marginTop: 0 }}>Revocation of {r.runtime === "claude" ? "Claude" : "Codex"} session</h3>
      <dl className="kv">
        <dt>On chain (revokeSession)</dt>
        <dd>
          <Badge tone={r.revokedOnChain ? "ok" : "bad"}>{r.revokedOnChain ? "revoked" : "not revoked"}</Badge>
        </dd>
        <dt>Account record</dt>
        <dd>{r.revokedAt ? new Date(r.revokedAt * 1000).toISOString() : "not recorded"}</dd>
        <dt>Hosted session key</dt>
        <dd>
          {key === "deleted"
            ? "deleted on the server"
            : key === "already_deleted"
              ? "already deleted"
              : "none (this session's key is not hosted)"}
        </dd>
      </dl>
      <p className="muted small panel-foot">
        On-chain revocation stops payments. Deleting the hosted key is a separate server step, reported here.
      </p>
    </section>
  );
}

export type Phase =
  | { kind: "idle" }
  | { kind: "prepared"; session: Address }
  | { kind: "created"; session: Address; balanceWei?: bigint }
  | { kind: "registered"; session: Address };

export function ClaudeSessionPanel(props: {
  api: TenantApi;
  vault: Address;
  owner: Address;
  chainId: number;
  activeClaude: string | undefined;
  onRegistered: () => void;
  /** Tests inject a wallet; the app uses the injected browser wallet. */
  wallet?: () => Eip1193;
}) {
  const { api, vault, owner, chainId } = props;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [loaded, setLoaded] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [perTx, setPerTx] = useState("10000");
  const [sessionCap, setSessionCap] = useState("20000");
  const [days, setDays] = useState("7");
  const [services, setServices] = useState<string>(DEMO_SERVICE_ID);
  const [review, setReview] = useState<PlannedTx>();

  const run = (f: () => Promise<void>) => {
    setBusy(true);
    setErr(undefined);
    f()
      .catch((e) => {
        if (e instanceof TenantApiError && e.code === "hosted_signer_disabled") setDisabled(true);
        setErr(claudeErrorText(e));
      })
      .finally(() => setBusy(false));
  };
  const wallet = async () => {
    const eth = (props.wallet ?? injectedWallet)();
    await connect(eth);
    await ensureChain(eth, chainId);
    return eth;
  };
  // resume from the server (any browser): never from browser storage, never by preparing a new key
  const resume = async () => {
    const r = await api.get<{ pending: PendingHosted | null }>("/api/hosted-session/pending");
    setPhase(resumePhase(r.pending));
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: load once per vault
  useEffect(() => {
    if (props.activeClaude) {
      setLoaded(true);
      return;
    }
    resume()
      .catch((e) => {
        if (e instanceof TenantApiError && e.code === "hosted_signer_disabled") setDisabled(true);
        else setErr(claudeErrorText(e));
      })
      .finally(() => setLoaded(true));
  }, [vault]);
  // explicit Owner decision only; a key whose address is on chain or funded needs a second, specific confirmation
  const discard = () =>
    run(async () => {
      if (!window.confirm("Discard this prepared Claude key? It is deleted on the server.")) return;
      try {
        await api.post("/api/hosted-session/discard", {});
      } catch (e) {
        if (!(e instanceof TenantApiError && e.code === "hosted_key_on_chain")) throw e;
        const r = await api.get<{ pending: PendingHosted | null }>("/api/hosted-session/pending");
        if (!r.pending) return setPhase({ kind: "idle" });
        if (!window.confirm(onChainDiscardWarning(r.pending.onChain))) return;
        await api.post("/api/hosted-session/discard", { acknowledgeOnChain: true });
      }
      setReview(undefined);
      setPhase({ kind: "idle" });
    });
  const plan = (session: Address): ClaudePlanInput => {
    const parsed = parseServices(services);
    if (typeof parsed === "string") throw new Error(parsed);
    const d = Number(days);
    if (!Number.isInteger(d) || d < 1) throw new Error("Session lifetime must be at least 1 day.");
    const now = Math.floor(Date.now() / 1000);
    return {
      vault,
      owner,
      session,
      perTxRaw: BigInt(perTx || "0"),
      sessionCapRaw: BigInt(sessionCap || "0"),
      expiry: now + d * 86_400,
      services: parsed,
      now,
    };
  };
  const checkBalance = async (session: Address) => {
    const eth = await wallet();
    const c = createPublicClient({ transport: custom(eth) });
    const balanceWei = await c.getBalance({ address: session });
    setPhase({ kind: "created", session, balanceWei });
  };

  if (!loaded) return null;
  const head = (badge: ReactNode) => (
    <div className="panel-head">
      <div>
        <h2>Claude session (Claude Web and Mobile)</h2>
        <p className="muted small">Hosted connector · the session key is sealed on the server</p>
      </div>
      {badge}
    </div>
  );
  if (disabled)
    return (
      <section className="panel" data-testid="claude-disabled">
        {head(<Badge>Not enabled</Badge>)}
        <p className="muted">
          Hosted Claude payments are not enabled on this deployment. Claude can still connect read-only.
        </p>
      </section>
    );
  if (props.activeClaude && phase.kind !== "registered")
    return (
      <section className="panel" data-testid="claude-active">
        {head(<Badge tone="ok">Session registered</Badge>)}
        <p>
          Active hosted Claude session <code>{props.activeClaude}</code>.
        </p>
        <p className="muted small">
          To stop Claude's payments, revoke this session under <a href="#sessions">Sessions</a> from your
          Owner wallet. Revoke it there before setting up a new one.
        </p>
      </section>
    );

  const current =
    phase.kind === "idle" ? 0 : phase.kind === "prepared" ? 1 : phase.kind === "created" ? 2 : 4;
  const funded =
    phase.kind === "created" && phase.balanceWei !== undefined && gasGuidance(phase.balanceWei).funded;
  return (
    <section className="panel" data-testid="claude-panel">
      {head(
        phase.kind === "registered" ? (
          <Badge tone="ok">Registered</Badge>
        ) : phase.kind === "idle" ? (
          <Badge>Not set up</Badge>
        ) : (
          <Badge tone="info">Setup in progress</Badge>
        ),
      )}
      <Stepper
        label="Claude session setup"
        current={current}
        steps={[
          { title: "Prepare key", hint: "Server creates it" },
          { title: "Create session", hint: "Your limits", wallet: true },
          { title: "Fund gas", hint: "tQDAY for fees", wallet: true },
          { title: "Register", hint: "Connect Claude" },
        ]}
      />
      {phase.kind === "idle" && (
        <div className="step-body">
          <p>
            The server creates Claude's session key and keeps it sealed; you only ever see its public address.
            Your vault's on-chain limits decide what Claude can spend.
          </p>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                try {
                  const r = await api.post<{ sessionAddress: string }>("/api/hosted-session/prepare", {});
                  setPhase({ kind: "prepared", session: getAddress(r.sessionAddress) });
                } catch (e) {
                  // another tab or browser prepared one: load it instead (the server never replaces it)
                  if (e instanceof TenantApiError && e.code === "hosted_key_pending") await resume();
                  else throw e;
                }
              })
            }
          >
            Prepare Claude session key
          </button>
        </div>
      )}
      {phase.kind !== "idle" && (
        <p className="small">
          Claude session address: <code data-testid="claude-address">{phase.session}</code>
        </p>
      )}
      {phase.kind === "prepared" && (
        <div className="step-body">
          <h3>
            Set Claude's limits and create the session <WalletMark />
          </h3>
          <p className="muted small">Amounts are raw tUSD8 units (6 decimals): 10000 = 0.01 tUSD8.</p>
          <div className="grid">
            <label>
              Per-payment limit
              <input
                inputMode="numeric"
                value={perTx}
                onChange={(e) => setPerTx(e.target.value.replace(/\D/g, ""))}
              />
              <span className="hint">{fmt6(BigInt(perTx || "0"))}</span>
            </label>
            <label>
              Session cap
              <input
                inputMode="numeric"
                value={sessionCap}
                onChange={(e) => setSessionCap(e.target.value.replace(/\D/g, ""))}
              />
              <span className="hint">{fmt6(BigInt(sessionCap || "0"))}</span>
            </label>
            <label>
              Session lifetime (days)
              <input
                inputMode="numeric"
                value={days}
                onChange={(e) => setDays(e.target.value.replace(/\D/g, ""))}
              />
            </label>
          </div>
          <label>
            Allowed services (bytes32, one per line)
            <textarea rows={2} value={services} onChange={(e) => setServices(e.target.value)} />
          </label>
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setReview(claudeCreateSessionTx(plan(phase.session)));
                })
              }
            >
              Review createSession
            </button>
            <button type="button" className="danger" disabled={busy} onClick={discard}>
              Discard this key
            </button>
          </div>
          {review && (
            <div className="card">
              <h3>
                {review.title} <WalletMark />
              </h3>
              <table>
                <tbody>
                  {review.details.map(([k, v]) => (
                    <tr key={k}>
                      <td className="muted">{k}</td>
                      <td>
                        <code>{v}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const eth = await wallet();
                    // D2: the vault is re-verified through the Owner's own wallet RPC right before sending
                    await assertPinnedVault(eth, vault, owner);
                    const ctx: OwnerContext = { owner, chainId };
                    const hash = await guardedSend(eth, ctx, review, requiresLegacyTx(chainId));
                    await waitForReceipt(eth, hash);
                    const c = createPublicClient({ transport: custom(eth) });
                    const s = await c.readContract({
                      address: vault,
                      abi: policyVaultAbi,
                      functionName: "getSession",
                      args: [phase.session],
                    });
                    if (BigInt(s.generation) === 0n || s.revoked)
                      throw new Error("createSession confirmed but the session is not active on chain.");
                    setReview(undefined);
                    await checkBalance(phase.session);
                  })
                }
              >
                {busy ? "Waiting for your wallet…" : "Open my wallet to confirm"}
              </button>
              <p className="muted small">Nothing is sent until you confirm in your wallet.</p>
            </div>
          )}
          <p className="muted small panel-foot">
            Already sent createSession for this address?{" "}
            <button
              type="button"
              className="small"
              disabled={busy}
              onClick={() => run(() => checkBalance(phase.session))}
            >
              Continue to gas check
            </button>
          </p>
        </div>
      )}
      {phase.kind === "created" && (
        <>
          <div className="step-body">
            <h3>
              Fund gas for Claude's payments <WalletMark />
            </h3>
            <p>
              Claude's session key sends its own payment transactions, so its address needs tQDAY. Send tQDAY
              from your wallet to <Addr value={phase.session} full />. The signer refuses a fee above{" "}
              {formatEther(HOSTED_FEE_CEILING_WEI)} tQDAY per payment.
            </p>
            {phase.balanceWei !== undefined && (
              <Notice tone={funded ? "ok" : "warn"} testId="claude-gas">
                Balance: <b>{formatEther(phase.balanceWei)} tQDAY</b>, enough for about{" "}
                {gasGuidance(phase.balanceWei).payments.toString()} payments at the fee ceiling.
                {!gasGuidance(phase.balanceWei).funded && <span className="err"> Not funded yet.</span>}
              </Notice>
            )}
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => run(() => checkBalance(phase.session))}>
                Check balance again
              </button>
            </div>
          </div>
          <div className="step-body">
            <h3>Register the Claude session</h3>
            <p className="muted small">
              The server checks the session on chain (active, unrevoked, market-data allowed) before it
              registers.
            </p>
            <div className="actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.post("/api/hosted-session/register", { sessionAddress: phase.session });
                    setPhase({ kind: "registered", session: phase.session });
                    props.onRegistered();
                  })
                }
              >
                Register
              </button>
              <button type="button" className="danger" disabled={busy} onClick={discard}>
                Discard this key
              </button>
            </div>
          </div>
        </>
      )}
      {phase.kind === "registered" && (
        <Notice tone="ok" testId="claude-registered">
          Registered. Connect the ProofMeter connector in Claude Web or Mobile and sign in with this account.
        </Notice>
      )}
      {err && (
        <Notice tone="bad" alert>
          {err}
        </Notice>
      )}
    </section>
  );
}
