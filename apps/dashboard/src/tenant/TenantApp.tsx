import type { Auth0Client } from "@auth0/auth0-spa-js";
import { AEVUM_TESTNET, DEMO_SERVICE_ID, requiresLegacyTx } from "@proofmeter/shared";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Address, getAddress } from "viem";
import { VaultDashboard } from "../App.js";
import type { ApiAuth } from "../api.js";
import { Button } from "../components/ui/button";
import { Addr, Badge, Notice, PageHead, Panel, Shell, Stepper, WalletMark } from "../ui.js";
import { initAuth } from "./auth.js";
import { ClaudeSessionPanel, type RevokeOutcome, RevokeOutcomeCard } from "./ClaudeSession.js";
import { DeploymentStatus } from "./DeploymentStatus.js";
import { DeploymentWatcher, type WatcherView } from "./finality.js";
import {
  acknowledgeNotSent,
  browserKV,
  type PolicyStepStatus,
  ProgressStorageError,
  ProgressStore,
  policyDoneOnChain,
  policyStatus,
  resolveStep,
  type StepAction,
  submitStep,
  validateSessionAddress,
} from "./flow.js";
import { ImportSessionForm, ImportVaultForm, importBlockedReason } from "./importExisting.js";
import { deployVaultTx, type PlannedTx, policyTxs } from "./onboarding.js";
import { PaymentApprovals } from "./PaymentApprovals.js";
import { assertPinnedVault, PINNED_VAULT, pinnedDeployment } from "./pinned.js";
import { createRegister } from "./register.js";
import { type Me, type TenantApi, TenantApiError, tenantApi } from "./tenantApi.js";
import {
  connect,
  type Eip1193,
  ensureChain,
  injectedWallet,
  personalSign,
  policyChainView,
} from "./wallet.js";

export interface TenantConfig {
  domain: string;
  clientId: string;
  audience: string;
  apiBase: string;
  /** Chain every Owner transaction must be on (VITE_CHAIN_ID, default Aevum testnet 44005). */
  chainId: number;
}

export function tenantConfigFromEnv(env: Record<string, string | undefined>): TenantConfig | undefined {
  const domain = env.VITE_AUTH0_DOMAIN;
  const clientId = env.VITE_AUTH0_CLIENT_ID;
  const audience = env.VITE_AUTH0_AUDIENCE;
  if (!domain || !clientId || !audience) return undefined;
  const chainId = env.VITE_CHAIN_ID ? Number(env.VITE_CHAIN_ID) : AEVUM_TESTNET.chainId;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return undefined;
  if (chainId !== PINNED_VAULT.chainId) return undefined; // D2: the vault identity is pinned to this chain
  return { domain, clientId, audience, apiBase: env.VITE_TENANT_API_URL ?? "", chainId };
}

const errText = (e: unknown) =>
  e instanceof TenantApiError ? e.code : e instanceof Error ? e.message.split("\n")[0] : String(e);

/** Shows one transaction in full and only then asks the Owner's wallet to confirm it. */
function ConfirmTx(props: { tx: PlannedTx; busy: boolean; onConfirm: () => void }) {
  return (
    <div className="card" data-testid="confirm-tx">
      <h3>
        {props.tx.title} <WalletMark />
      </h3>
      <table>
        <tbody>
          {props.tx.details.map(([k, v]) => (
            <tr key={k}>
              <td className="muted">{k}</td>
              <td>
                <code>{v}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        Your wallet will show this transaction; nothing is sent until you confirm it there.
      </p>
      <Button type="button" disabled={props.busy} onClick={props.onConfirm}>
        {props.busy ? "Waiting for your wallet…" : "Open my wallet to confirm"}
      </Button>
    </div>
  );
}

/** Wallet state for display and button gating. Every send re-reads the wallet anyway (flow.ts). */
function useOwnerWallet(expectedChainId: number) {
  const [eth, setEth] = useState<Eip1193>();
  const [account, setAccount] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const refresh = useCallback(async (e: Eip1193) => {
    const acc = (await e.request({ method: "eth_accounts" })) as string[] | undefined;
    const ch = (await e.request({ method: "eth_chainId" })) as string;
    setAccount(acc?.[0] ? getAddress(acc[0]) : undefined);
    setChainId(Number(ch));
  }, []);
  useEffect(() => {
    if (!eth?.on) return;
    const h = () => void refresh(eth);
    eth.on("accountsChanged", h);
    eth.on("chainChanged", h);
    return () => {
      eth.removeListener?.("accountsChanged", h);
      eth.removeListener?.("chainChanged", h);
    };
  }, [eth, refresh]);
  const connectWallet = async () => {
    const e = injectedWallet();
    await connect(e);
    setEth(e);
    await refresh(e);
    return e;
  };
  const switchChain = async () => {
    if (!eth) return;
    await ensureChain(eth, expectedChainId);
    await refresh(eth);
  };
  return { eth, account, chainId, connectWallet, switchChain };
}

function WalletBar(props: {
  w: ReturnType<typeof useOwnerWallet>;
  owner: Address | null;
  expectedChainId: number;
}) {
  const { w, owner, expectedChainId } = props;
  if (!w.eth)
    return (
      <div className="actions">
        <Button type="button" onClick={() => w.connectWallet().catch(() => {})}>
          Connect Owner wallet
        </Button>
        <span className="muted small">
          Every step below is sent from your own wallet; nothing is signed for you.
        </span>
      </div>
    );
  const wrongAccount = owner && w.account !== getAddress(owner);
  const wrongChain = w.chainId !== expectedChainId;
  return (
    <div className="card" data-testid="wallet-bar">
      <div className="actions" style={{ marginTop: 0 }}>
        <span className="small muted">Owner wallet</span>
        {w.account ? <Addr value={w.account} full /> : <span className="muted">no account</span>}
        {!wrongAccount && !wrongChain ? (
          <Badge tone="ok">Ready to sign</Badge>
        ) : (
          <Badge tone="bad">Transactions blocked</Badge>
        )}
        <span className="small muted">chain {w.chainId ?? "?"}</span>
      </div>
      {wrongAccount && (
        <Notice tone="bad" alert>
          This is not your registered Owner wallet {owner}. Switch accounts in your wallet; every transaction
          is blocked until you do.
        </Notice>
      )}
      {wrongChain && (
        <Notice tone="bad" alert>
          Wrong network.{" "}
          <Button variant="outline" size="sm" type="button" onClick={() => w.switchChain().catch(() => {})}>
            Switch to chain {expectedChainId}
          </Button>
        </Notice>
      )}
    </div>
  );
}

function StepStatusLine(props: { s: PolicyStepStatus }) {
  const a = props.s.action;
  const label =
    a.kind === "done" || a.kind === "done_on_chain"
      ? "done"
      : a.kind === "pending"
        ? `pending (${a.txHash})`
        : a.kind === "unknown"
          ? "needs your check"
          : a.kind === "retry"
            ? "reverted: retry needed"
            : "to do";
  const tone =
    a.kind === "done" || a.kind === "done_on_chain"
      ? "ok"
      : a.kind === "unknown" || a.kind === "retry"
        ? "bad"
        : a.kind === "pending"
          ? "warn"
          : "neutral";
  return (
    <li>
      {props.s.tx.title}: <Badge tone={tone}>{label}</Badge>
    </li>
  );
}

/** pending / unknown blocks: no new transaction until the Owner resolves it. */
function InFlight(props: { action: StepAction; onCheck: () => void; onNotSent: () => void; busy: boolean }) {
  const a = props.action;
  return (
    <div className="card" role={a.kind === "unknown" ? "alert" : undefined}>
      {a.kind === "pending" ? (
        <p>
          A transaction for this step is already submitted and still pending: <code>{a.txHash}</code>. Nothing
          new will be sent until it confirms or fails.
        </p>
      ) : (
        <p className="err">
          A previous attempt may have reached your wallet{"txHash" in a && a.txHash ? ` (${a.txHash})` : ""}{" "}
          but its outcome is unknown. Open your wallet's activity list first. If it shows the transaction,
          wait for it. Only if you are sure nothing was sent, allow a new attempt.
        </p>
      )}
      <div className="actions">
        <Button type="button" disabled={props.busy} onClick={props.onCheck}>
          Check again
        </Button>
        {a.kind === "unknown" && (
          <Button variant="outline" type="button" disabled={props.busy} onClick={props.onNotSent}>
            I checked my wallet: it was not sent
          </Button>
        )}
      </div>
    </div>
  );
}

/** Durable step records of one store for the import guard; unreadable storage counts as a problem. */
function stepRecords(store: ProgressStore): { records: Array<{ id: string; status: string }>; bad: boolean } {
  try {
    return { records: Object.entries(store.all()).map(([id, r]) => ({ id, status: r.status })), bad: false };
  } catch {
    return { records: [], bad: true };
  }
}

function Onboarding(props: { api: TenantApi; me: Me; reload: () => void; config: TenantConfig }) {
  const { api, me, reload, config } = props;
  const expectedChainId = config.chainId;
  const w = useOwnerWallet(expectedChainId);
  const [busy, setBusy] = useState(false);
  // an existing-vault/session registration is in flight: every transaction action is locked meanwhile
  const [importing, setImporting] = useState(false);
  const locked = busy || importing;
  const [msg, setMsg] = useState<string>();
  // D3: durable storage or nothing. Never an in-memory fallback for Owner transactions.
  const storage = useMemo(() => browserKV(), []);
  const kv = storage.ok ? storage.kv : undefined;
  const [storageProblem, setStorageProblem] = useState<ProgressStorageError>();
  const owner = me.tenant?.ownerAddress ? getAddress(me.tenant.ownerAddress) : undefined;
  const ownerOk = !!owner && w.account === owner && w.chainId === expectedChainId;
  /** Every Owner transaction control requires: the Owner wallet, the right chain, durable healthy storage. */
  const canSend = ownerOk && !!kv && !storageProblem;
  const ctx = owner ? { owner, chainId: expectedChainId } : undefined;
  const legacy = requiresLegacyTx(expectedChainId);
  const run = async (fn: () => Promise<void>) => {
    if (importing) return; // never start a transaction action while a registration request is in flight
    setBusy(true);
    setMsg(undefined);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ProgressStorageError) setStorageProblem(e);
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // deploy step
  const deployStore = useMemo(
    () =>
      owner && kv ? new ProgressStore(kv, { chainId: expectedChainId, owner, vault: "deploy" }) : undefined,
    [kv, owner, expectedChainId],
  );
  const [deployAction, setDeployAction] = useState<StepAction>();
  const [deployTx, setDeployTx] = useState<PlannedTx>();
  // policy step
  const vault = me.vault ? getAddress(me.vault.address) : undefined;
  const policyStore = useMemo(
    () =>
      owner && vault && kv ? new ProgressStore(kv, { chainId: expectedChainId, owner, vault }) : undefined,
    [kv, owner, vault, expectedChainId],
  );
  const [session, setSession] = useState("");
  const [amounts, setAmounts] = useState({
    deposit: "100000",
    ownerCap: "100000",
    velocity: "30000",
    perTx: "10000",
    sessionCap: "50000",
    days: "30",
  });
  const [policy, setPolicy] = useState<Awaited<ReturnType<typeof policyStatus>> & { session: Address }>();

  const checkDeploy = useCallback(async () => {
    if (!w.eth || !deployStore) return;
    setDeployAction(await resolveStep(w.eth, deployStore, "deploy"));
  }, [w.eth, deployStore]);
  useEffect(() => {
    if (me.onboardingStep === "deploy_vault")
      checkDeploy().catch((e) => {
        if (e instanceof ProgressStorageError) setStorageProblem(e);
        setMsg(errText(e));
      });
  }, [me.onboardingStep, checkDeploy]);

  // One registration request per check; the server re-verifies T5 (see register.ts).
  const registerDeploy = useMemo(() => createRegister(api, reload), [api, reload]);

  // Persistent deployment status: recreated from the stored transaction hash after every reload.
  const watchedDeploy =
    me.onboardingStep === "deploy_vault" && deployAction?.kind === "done" ? deployAction.txHash : undefined;
  const [deployView, setDeployView] = useState<WatcherView>();
  const watcherRef = useRef<DeploymentWatcher>(undefined);
  useEffect(() => {
    if (!w.eth || !watchedDeploy) return;
    const watcher = new DeploymentWatcher({
      eth: w.eth,
      txHash: watchedDeploy,
      register: registerDeploy,
      onChange: setDeployView,
    });
    watcherRef.current = watcher;
    watcher.start();
    return () => {
      watcher.stop();
      if (watcherRef.current === watcher) watcherRef.current = undefined;
    };
  }, [w.eth, watchedDeploy, registerDeploy]);

  if (me.chainId !== expectedChainId)
    return (
      <section className="card">
        <p className="err">
          The service reports chain {me.chainId}, but this Dashboard is built for chain {expectedChainId}.
          Nothing can be sent until they agree.
        </p>
      </section>
    );

  if (me.onboardingStep === "prove_owner")
    return (
      <Panel>
        <h2>
          Prove your Owner wallet <WalletMark />
        </h2>
        <p>
          Sign a one-time message that proves you control this wallet. Signing costs nothing and authorizes no
          transaction.
        </p>
        <Button
          type="button"
          disabled={locked}
          onClick={() =>
            run(async () => {
              const eth = w.eth ?? (await w.connectWallet());
              const account = await connect(eth);
              const c = await api.post<{ nonce: string; message: string }>(
                "/api/onboarding/owner-challenge",
                {
                  ownerAddress: account,
                },
              );
              const signature = await personalSign(eth, account, c.message);
              await api.post("/api/onboarding/owner-proof", { nonce: c.nonce, signature });
              reload();
            })
          }
        >
          Connect wallet and sign
        </Button>
        {msg && (
          <p className="err" role="alert">
            {msg}
          </p>
        )}
      </Panel>
    );

  const bar = <WalletBar w={w} owner={owner ?? null} expectedChainId={expectedChainId} />;

  // D3 fail-closed: without durable storage no Owner transaction can be offered at all.
  if (!storage.ok && (me.onboardingStep === "deploy_vault" || me.onboardingStep === "create_session"))
    return (
      <section className="card">
        <h2>Transactions are disabled in this browser</h2>
        <p className="err">{storage.reason}</p>
      </section>
    );
  const activeStore = me.onboardingStep === "deploy_vault" ? deployStore : policyStore;
  const storageBanner = storageProblem && (
    <div className="card">
      <p className="err">
        {storageProblem.sentTxHash
          ? `A transaction was sent (${storageProblem.sentTxHash}) but could not be recorded. Do not send it again.`
          : storageProblem.message}{" "}
        All transactions are paused.
      </p>
      <p className="muted">
        Open your wallet's activity list and check every recent ProofMeter transaction first. Chain state is
        always checked again before anything is offered.
      </p>
      <Button
        variant="outline"
        type="button"
        disabled={locked}
        onClick={() =>
          run(async () => {
            activeStore?.reset();
            setStorageProblem(undefined);
          })
        }
      >
        I checked my wallet activity: reset the local record
      </Button>
    </div>
  );

  if (me.onboardingStep === "deploy_vault" && ctx && deployStore) {
    const a = deployAction;
    const send = (allowRetry: boolean) =>
      run(async () => {
        if (!w.eth || !deployTx) throw new Error("Connect your wallet first.");
        await submitStep({ eth: w.eth, ctx, store: deployStore, tx: deployTx, legacy, allowRetry });
        // once confirmed, checkDeploy() turns the step "done" and the status view takes over (no auto-register here)
        await checkDeploy();
      });
    return (
      <Panel>
        <h2>
          Deploy your own PolicyVault <WalletMark />
        </h2>
        <p>
          You need a little tQDAY for gas and some tUSD8 on the QDay Aevum testnet (chain 44005). Get both
          yourself from the QDay faucet (Discord <code>/faucet &lt;your address&gt;</code> or
          faucet.qday.info). ProofMeter never sends funds for you.
        </p>
        {bar}
        {storageBanner}
        {w.eth && a?.kind === "done" && (
          <DeploymentStatus
            txHash={a.txHash}
            view={deployView}
            onRefresh={() => void watcherRef.current?.refresh()}
          />
        )}
        {w.eth && (a?.kind === "pending" || a?.kind === "unknown") && (
          <InFlight
            action={a}
            busy={locked}
            onCheck={() => run(checkDeploy)}
            onNotSent={() =>
              run(async () => {
                acknowledgeNotSent(deployStore, "deploy");
                await checkDeploy();
              })
            }
          />
        )}
        {w.eth &&
          (a?.kind === "ready" || a?.kind === "retry") &&
          (deployTx ? (
            <ConfirmTx tx={deployTx} busy={locked || !canSend} onConfirm={() => send(a.kind === "retry")} />
          ) : (
            <>
              {a.kind === "retry" && <p className="err">Your previous deployment reverted ({a.txHash}).</p>}
              <Button
                type="button"
                disabled={locked || !canSend}
                onClick={() =>
                  run(async () => {
                    // D2: the server's deploy info is only COMPARED with the pinned build; the pinned
                    // token/registry are what the Owner deploys with
                    const p = await pinnedDeployment(
                      await api.get<Parameters<typeof pinnedDeployment>[0]>("/api/onboarding/deploy"),
                    );
                    setDeployTx(deployVaultTx(p.creationCode, p.token, p.registry));
                  })
                }
              >
                {a.kind === "retry" ? "Review the deployment again" : "Review the deployment"}
              </Button>
            </>
          ))}
        {msg && (
          <p className="err" role="alert">
            {msg}
          </p>
        )}
        <ImportVaultForm
          api={api}
          onDone={reload}
          onBusyChange={setImporting}
          blockedReason={importBlockedReason({
            busy,
            storageProblem: !!storageProblem || stepRecords(deployStore).bad,
            records: stepRecords(deployStore).records,
            confirmedBlocks: true,
          })}
        />
      </Panel>
    );
  }

  if (me.onboardingStep === "create_session" && ctx && vault && policyStore) {
    const field = (k: keyof typeof amounts, label: string) => (
      <label key={k}>
        {label}{" "}
        <input
          value={amounts[k]}
          onChange={(e) => setAmounts({ ...amounts, [k]: e.target.value.replace(/[^0-9]/g, "") })}
        />
      </label>
    );
    let inFlight: Array<[string, { status: string }]> = [];
    try {
      inFlight = Object.entries(policyStore.all()).filter(
        ([, r]) => r.status === "submitting" || r.status === "submitted",
      );
    } catch (e) {
      if (e instanceof ProgressStorageError && !storageProblem) queueMicrotask(() => setStorageProblem(e));
    }
    // D1 + D3: validate, plan, then reconcile against the chain and the stored records BEFORE showing anything
    const review = async () => {
      if (!w.eth) throw new Error("Connect your Owner wallet first.");
      const check = validateSessionAddress(session, { owner: ctx.owner, vault });
      if (!check.ok) {
        setPolicy(undefined);
        throw new Error(check.error);
      }
      const days = Number(amounts.days);
      if (!Number.isInteger(days) || days < 1) throw new Error("Session lifetime must be at least 1 day.");
      // D2: the vault (the approve spender) is verified through the Owner's own wallet RPC; the token is pinned
      await assertPinnedVault(w.eth, vault, ctx.owner);
      const targets = {
        depositRaw: BigInt(amounts.deposit || "0"),
        ownerCapRaw: BigInt(amounts.ownerCap || "0"),
        velocityCapRaw: BigInt(amounts.velocity || "0"),
        halfLifeSec: 120n,
      };
      const txs = policyTxs({
        token: PINNED_VAULT.token,
        vault,
        owner: ctx.owner,
        session: check.address,
        serviceId: DEMO_SERVICE_ID,
        ...targets,
        perTxRaw: BigInt(amounts.perTx || "0"),
        sessionCapRaw: BigInt(amounts.sessionCap || "0"),
        expiry: Math.floor(Date.now() / 1000) + days * 86_400,
      });
      const view = policyChainView(w.eth, {
        token: PINNED_VAULT.token,
        vault,
        owner: ctx.owner,
        session: check.address,
      });
      const done = await policyDoneOnChain(view, { ...targets, session: check.address });
      const status = await policyStatus(w.eth, policyStore, txs, done);
      setPolicy({ ...status, session: check.address });
      if (!status.next && !status.blockedBy) {
        await api.post("/api/onboarding/session", { sessionAddress: check.address });
        reload();
      }
    };
    return (
      <Panel>
        <h2>
          Fund the vault, set your limits and create the Codex session <WalletMark />
        </h2>
        <p>
          Create the Codex session key on your own computer (for example <code>cast wallet new</code>, saved
          as the plugin's local keystore) and paste only its <b>public address</b> here. Amounts are raw tUSD8
          units (6 decimals).
        </p>
        <ImportSessionForm
          api={api}
          owner={ctx.owner}
          vault={vault}
          onDone={reload}
          onBusyChange={setImporting}
          blockedReason={importBlockedReason({
            busy,
            storageProblem: !!storageProblem || stepRecords(policyStore).bad,
            records: stepRecords(policyStore).records,
          })}
        />
        {bar}
        {storageBanner}
        {inFlight.length > 0 && !policy && (
          <p className="err">
            A transaction from an earlier visit may still be in flight (
            {inFlight.map(([id]) => id).join(", ")}). Review checks it on chain before anything else is sent.
          </p>
        )}
        <label>
          Codex session address{" "}
          <input
            value={session}
            onChange={(e) => {
              setSession(e.target.value.trim());
              setPolicy(undefined);
            }}
            placeholder="0x…"
          />
        </label>
        <div className="pm-fields">
          {field("deposit", "Deposit")}
          {field("ownerCap", "Owner cap")}
          {field("velocity", "Velocity cap")}
          {field("perTx", "Per-payment limit")}
          {field("sessionCap", "Session cap")}
          {field("days", "Session lifetime (days)")}
        </div>
        <Button type="button" disabled={locked || !canSend} onClick={() => run(review)}>
          {policy ? "Check again" : "Review the transactions"}
        </Button>
        {policy && (
          <ol className="checklist">
            {policy.steps.map((s) => (
              <StepStatusLine key={s.tx.id} s={s} />
            ))}
          </ol>
        )}
        {policy?.blockedBy &&
          (policy.blockedBy.action.kind === "pending" || policy.blockedBy.action.kind === "unknown") && (
            <InFlight
              action={policy.blockedBy.action}
              busy={locked}
              onCheck={() => run(review)}
              onNotSent={() =>
                run(async () => {
                  acknowledgeNotSent(policyStore, (policy.blockedBy as PolicyStepStatus).tx.id);
                  await review();
                })
              }
            />
          )}
        {policy?.next && w.eth && (
          <ConfirmTx
            tx={policy.next.tx}
            busy={locked || !canSend}
            onConfirm={() =>
              run(async () => {
                const next = policy.next as PolicyStepStatus;
                if (!w.eth) throw new Error("Connect your Owner wallet first.");
                await assertPinnedVault(w.eth, vault, ctx.owner); // D2: re-verified right before each send
                const r = await submitStep({
                  eth: w.eth,
                  ctx,
                  store: policyStore,
                  tx: next.tx,
                  legacy,
                  allowRetry: next.action.kind === "retry",
                });
                if (r.state === "reverted") setMsg(`${next.tx.title} reverted on chain (${r.txHash}).`);
                await review();
              })
            }
          />
        )}
        {msg && (
          <p className="err" role="alert">
            {msg}
          </p>
        )}
      </Panel>
    );
  }
  return bar;
}

/** Read-only (viewer) notice. Blocked attempts are off-chain observations and are never shown as chain events. */
export function ViewerBanner(props: { vault: string | undefined }) {
  return (
    <Notice tone="info" title="Read-only view" testId="viewer-banner">
      <p>
        You are viewing the Owner's vault <code>{props.vault ?? "(not available)"}</code> with read-only
        access. You cannot send transactions, change policies or manage sessions.
      </p>
      <p className="muted small">
        Everything here is read from the chain (receipts, budgets, session status). Blocked payment attempts
        are off-chain observations recorded on the agent's own computer; they are not on-chain events and are
        not shown here.
      </p>
    </Notice>
  );
}

function CodexSetup(props: { api: TenantApi; active: string | undefined }) {
  const [err, setErr] = useState<string>();
  return (
    <Panel data-testid="codex-setup">
      <div className="panel-head">
        <div>
          <h2>Codex Desktop</h2>
          <p className="muted small">Local plugin · the session key stays on your computer</p>
        </div>
        {props.active ? <Badge tone="ok">Session registered</Badge> : <Badge>No active session</Badge>}
      </div>
      {props.active && (
        <p className="small">
          Session <Addr value={props.active} />
        </p>
      )}
      <ol className="checklist small">
        <li>Download the session descriptor below. It contains public addresses only.</li>
        <li>
          Save it as <code>session.json</code> in the ProofMeter Codex plugin data folder, next to your local
          session keystore.
        </li>
        <li>Restart Codex Desktop. Payments it makes appear under Activity once they are on chain.</li>
      </ol>
      <Button
        type="button"
        onClick={() =>
          props.api
            .get<Record<string, unknown>>("/api/codex-descriptor")
            .then((d) => {
              const a = document.createElement("a");
              a.href = URL.createObjectURL(
                new Blob([`${JSON.stringify({ runtime: "codex", ...d }, null, 2)}\n`], {
                  type: "application/json",
                }),
              );
              a.download = "session.json";
              a.click();
            })
            .catch((e) => setErr(errText(e)))
        }
      >
        Download session.json
      </Button>
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
      <p className="muted small panel-foot">
        Blocked or pending attempts recorded by your local Codex plugin stay on your computer and are not
        shown in this Dashboard.
      </p>
    </Panel>
  );
}

/**
 * Polls the Owner's approval queue. A failed read is reported as "unavailable", never as zero waiting
 * payments: "nothing to approve" is only shown after the queue was actually read.
 */
export type ApprovalQueue =
  | { state: "loading" }
  | { state: "ok"; waiting: number }
  | { state: "unavailable" }
  /** This deployment has no approval queue (the route answers 404): no claim about approvals is made. */
  | { state: "disabled" };
export function useWaitingApprovals(api: TenantApi, enabled: boolean): ApprovalQueue {
  const [q, setQ] = useState<ApprovalQueue>({ state: "loading" });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () =>
      api
        .get<{ intents: Array<{ status: string }> }>("/api/approvals")
        .then((r) => {
          if (live)
            setQ({ state: "ok", waiting: r.intents.filter((i) => i.status === "awaiting_approval").length });
        })
        .catch((e: unknown) => {
          if (!live) return;
          setQ(
            e instanceof TenantApiError && e.status === 404
              ? { state: "disabled" }
              : { state: "unavailable" },
          );
        });
    load();
    const t = setInterval(load, 10_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api, enabled]);
  return q;
}

const ONBOARDING_STEPS = [
  { title: "Prove Owner wallet", hint: "Free signature", wallet: true },
  { title: "Deploy PolicyVault", hint: "One transaction", wallet: true },
  { title: "Fund and set limits", hint: "Creates the Codex session", wallet: true },
  { title: "Ready", hint: "Dashboard and agents" },
];
const ONBOARDING_INDEX: Record<Me["onboardingStep"], number> = {
  prove_owner: 0,
  deploy_vault: 1,
  create_session: 2,
  ready: 4,
  viewer: 4,
};

export function TenantApp(props: { config: TenantConfig }) {
  const { config } = props;
  const [client, setClient] = useState<Auth0Client>();
  const [authed, setAuthed] = useState<boolean>();
  const [me, setMe] = useState<Me>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    // StrictMode mounts twice in development: both mounts share one initialization (see auth.ts), and only
    // the mount that is still current applies the result, success or failure.
    let cancelled = false;
    initAuth(config)
      .then(async (c) => {
        const a = await c.isAuthenticated();
        if (!cancelled) {
          setClient(c);
          setAuthed(a);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(errText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [config]);

  const signInAgain = () => {
    setError(undefined);
    initAuth(config)
      .then((c) => c.loginWithRedirect())
      .catch((e) => setError(errText(e)));
  };

  const getToken = useCallback(async () => {
    if (!client) throw new Error("not signed in");
    const t = await client.getTokenSilently({ authorizationParams: { audience: config.audience } });
    if (!t) throw new Error("no access token");
    return t;
  }, [client, config.audience]);
  const api = useMemo(() => tenantApi(config.apiBase, getToken), [config.apiBase, getToken]);
  const auth: ApiAuth = useMemo(() => ({ getToken, base: config.apiBase }), [getToken, config.apiBase]);
  const reload = useCallback(() => {
    api
      .get<Me>("/api/me")
      .then(setMe)
      .catch((e) => setError(errText(e)));
  }, [api]);
  useEffect(() => {
    if (authed) reload();
  }, [authed, reload]);

  if (error)
    return (
      <div className="signin">
        <Notice tone="bad" alert title="Something went wrong">
          <p>{error}</p>
        </Notice>
        {!authed && (
          <div className="actions">
            <Button type="button" onClick={signInAgain}>
              Sign in again
            </Button>
          </div>
        )}
      </div>
    );
  if (authed === undefined)
    return (
      <main className="wrap">
        <p className="muted">Loading…</p>
      </main>
    );
  if (!authed)
    return (
      <div className="signin">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            P
          </span>
          ProofMeter
        </div>
        <h1>Payment governance for AI agents</h1>
        <p className="muted">
          Sign in to manage your PolicyVault, the spending limits your agents pay within, and their payment
          sessions.
        </p>
        <Button type="button" onClick={() => client?.loginWithRedirect()}>
          Sign in
        </Button>
        <p className="muted small panel-foot">
          Public evidence demo: <a href="?view=demo">?view=demo</a>
        </p>
      </div>
    );
  const logout = () =>
    client?.logout({ logoutParams: { returnTo: `${window.location.origin}${window.location.pathname}` } });
  const signOut = (
    <Button variant="outline" size="sm" type="button" onClick={logout}>
      Sign out
    </Button>
  );
  if (!me)
    return (
      <Shell actions={signOut}>
        <p className="muted">Loading your account…</p>
      </Shell>
    );
  if (me.role === "viewer")
    return me.vault ? (
      <VaultDashboard
        auth={auth}
        readOnly
        access="viewer"
        actions={signOut}
        banner={<ViewerBanner vault={me.vault.address} />}
      />
    ) : (
      <Shell access="viewer" actions={signOut}>
        <ViewerBanner vault={undefined} />
      </Shell>
    );
  if (me.onboardingStep !== "ready")
    return (
      <Shell access="owner" actions={signOut}>
        <PageHead
          title="Set up your vault"
          sub="Three Owner-wallet steps. Your progress is kept; you can leave and come back at any point."
        />
        <Stepper steps={ONBOARDING_STEPS} current={ONBOARDING_INDEX[me.onboardingStep]} label="Vault setup" />
        <Onboarding api={api} me={me} reload={reload} config={config} />
      </Shell>
    );
  return <OwnerDashboard api={api} auth={auth} me={me} config={config} reload={reload} actions={signOut} />;
}

/**
 * Records the Owner's confirmed on-chain revoke in the account registry. The server re-reads the chain and
 * answers not_revoked_on_chain while its RPC lags the wallet's, so that answer is retried; any other error, or
 * still not seeing it after every attempt, throws. The on-chain revocation itself is not affected either way.
 */
export async function recordRevocation(
  api: Pick<TenantApi, "post">,
  session: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<RevokeOutcome> {
  const attempts = opts.attempts ?? 24;
  for (let i = 0; i < attempts; i++) {
    try {
      return await api.post<RevokeOutcome>("/api/sessions/revoke", { sessionAddress: session });
    } catch (e) {
      if (!(e instanceof TenantApiError) || e.code !== "not_revoked_on_chain") throw e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, opts.delayMs ?? 5000));
    }
  }
  throw new Error(`the server still did not see the revocation on chain after ${attempts} attempts`);
}

export function OwnerDashboard(props: {
  api: TenantApi;
  auth: ApiAuth;
  me: Me;
  config: TenantConfig;
  reload: () => void;
  actions: ReactNode;
}) {
  const { api, me, config, reload } = props;
  const [revoked, setRevoked] = useState<RevokeOutcome>();
  const queue = useWaitingApprovals(api, true);
  const waiting = queue.state === "ok" ? queue.waiting : 0;
  const activeOf = (rt: string) => me.sessions.find((s) => s.runtime === rt && s.revokedAt === null)?.address;
  return (
    <VaultDashboard
      auth={props.auth}
      access="owner"
      actions={props.actions}
      registry={me.sessions}
      suspended={me.vault?.suspended ?? null}
      extraCount={waiting}
      approvalState={queue.state === "ok" ? "checked" : queue.state === "disabled" ? undefined : queue.state}
      attentionExtra={
        queue.state === "unavailable" ? (
          <Notice tone="warn" title="Approval status unavailable">
            The approval queue could not be read, so payments may be waiting for you. It is retried every 10
            seconds; see <a href="#governance">Governance</a>.
          </Notice>
        ) : waiting > 0 ? (
          <Notice
            tone="warn"
            title={`${waiting} payment${waiting === 1 ? "" : "s"} waiting for your approval`}
          >
            <a href="#governance">Review under Governance</a>
          </Notice>
        ) : undefined
      }
      sessionsAfter={revoked && <RevokeOutcomeCard r={revoked} />}
      approvals={<PaymentApprovals api={api} />}
      approvalsCount={waiting}
      integrations={
        <div className="grid-2">
          <CodexSetup api={api} active={activeOf("codex")} />
          {me.vault && me.tenant?.ownerAddress && (
            <ClaudeSessionPanel
              api={api}
              vault={getAddress(me.vault.address)}
              owner={getAddress(me.tenant.ownerAddress)}
              chainId={config.chainId}
              activeClaude={activeOf("claude")}
              onRegistered={reload}
            />
          )}
        </div>
      }
      settingsExtra={
        <p className="muted small">
          Signed-in Owner address: <code>{me.tenant?.ownerAddress ?? "not proven yet"}</code>. Agent setup
          (Codex Desktop, Claude Web and Mobile) is under <a href="#agents">Agents &amp; Sessions</a>.
        </p>
      }
      onRevoked={async (session) => {
        setRevoked(await recordRevocation(api, session));
        reload();
      }}
    />
  );
}
