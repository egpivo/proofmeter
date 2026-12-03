import { type Address, getAddress, type Hex, isAddress, numberToHex, zeroAddress } from "viem";
import { createSessionStepId, type PlannedTx } from "./onboarding.js";
import type { Eip1193 } from "./wallet.js";

/*
 * Owner transaction flow for onboarding, without React, so every rule here is unit-tested against a fake
 * wallet. The rules:
 *  - D1: the Codex session address is validated BEFORE any transaction is planned or shown.
 *  - D4: immediately before EVERY eth_sendTransaction the wallet's current account and chain are read
 *        again from the wallet (never from cached UI state) and must equal the registered Owner and the
 *        expected chain; otherwise nothing is sent.
 *  - D3: in-flight and submitted transactions are recorded (public metadata only) before and right after
 *        the wallet prompt, so a reload can never send the same step twice. Chain state and receipts are
 *        authoritative: the stored record only says which hash to look at.
 */

// ------------------------------------------------------------------ D1: session address
export type SessionCheck = { ok: true; address: Address } | { ok: false; error: string };

export function validateSessionAddress(raw: string, ctx: { owner: Address; vault?: Address }): SessionCheck {
  const v = raw.trim();
  if (!isAddress(v, { strict: false }))
    return { ok: false, error: "Enter the Codex session's public address (0x…)." };
  const a = getAddress(v);
  if (a === zeroAddress) return { ok: false, error: "The session address cannot be the zero address." };
  if (a === getAddress(ctx.owner))
    return { ok: false, error: "The session must be a separate key, never your Owner wallet." };
  if (ctx.vault && a === getAddress(ctx.vault))
    return { ok: false, error: "The session cannot be the vault itself." };
  return { ok: true, address: a };
}

// ------------------------------------------------------------------ D4: Owner + chain guard
export class WalletMismatchError extends Error {
  constructor(
    readonly code: "wrong_account" | "wrong_chain" | "no_account",
    message: string,
  ) {
    super(message);
  }
}

export interface OwnerContext {
  owner: Address;
  chainId: number;
}

/** Reads the wallet's CURRENT account and chain (no prompt) and throws unless both match. */
export async function assertOwnerContext(eth: Eip1193, ctx: OwnerContext): Promise<Address> {
  const accounts = (await eth.request({ method: "eth_accounts" })) as string[] | undefined;
  const chain = (await eth.request({ method: "eth_chainId" })) as string;
  const account = accounts?.[0];
  if (!account) throw new WalletMismatchError("no_account", "Connect your Owner wallet first.");
  if (getAddress(account) !== getAddress(ctx.owner))
    throw new WalletMismatchError(
      "wrong_account",
      `The connected wallet ${getAddress(account)} is not your registered Owner ${getAddress(ctx.owner)}.`,
    );
  if (chain?.toLowerCase() !== numberToHex(ctx.chainId))
    throw new WalletMismatchError("wrong_chain", `Switch your wallet to chain ${ctx.chainId}.`);
  return getAddress(account);
}

/** Sends one planned transaction, re-checking the Owner and chain immediately before the wallet call. */
export async function guardedSend(
  eth: Eip1193,
  ctx: OwnerContext,
  tx: PlannedTx,
  legacy: boolean,
): Promise<Hex> {
  const from = await assertOwnerContext(eth, ctx);
  const params: Record<string, string> = { from, data: tx.data };
  if (tx.to) params.to = tx.to;
  if (legacy) params.type = "0x0";
  return (await eth.request({ method: "eth_sendTransaction", params: [params] })) as Hex;
}

// ------------------------------------------------------------------ D3: durable progress
export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  /** True only for storage that survives a reload (browser localStorage). Owner transactions require it. */
  readonly durable?: boolean;
}

/** In-memory storage: NOT durable, so it never permits Owner transactions. Tests may mark it durable. */
export class MemoryKV implements KV {
  readonly m = new Map<string, string>();
  readonly durable: boolean;
  constructor(o: { simulateDurable?: boolean } = {}) {
    this.durable = o.simulateDurable === true;
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

export type StorageCheck = { ok: true; kv: KV } | { ok: false; reason: string };

/**
 * Durable progress storage, or an explicit refusal. There is NO silent in-memory fallback: without storage
 * that survives a reload, a reload could re-send a transaction, so Owner transactions stay disabled.
 */
export function browserKV(getStorage: () => Storage = () => window.localStorage): StorageCheck {
  const unavailable = (why: string): StorageCheck => ({
    ok: false,
    reason:
      `This browser does not allow ProofMeter to keep a durable record of your submitted transactions (${why}). ` +
      "Without it a reload could send the same transaction twice, so transactions are disabled here. " +
      "Leave private browsing, or allow site data for this page, then reload.",
  });
  let ls: Storage;
  try {
    ls = getStorage();
    if (!ls) return unavailable("no localStorage");
    const probe = "proofmeter.storage-probe";
    const value = `${Date.now()}`;
    ls.setItem(probe, value);
    const back = ls.getItem(probe);
    ls.removeItem(probe);
    if (back !== value) return unavailable("storage did not keep a test value");
  } catch (e) {
    return unavailable(e instanceof Error ? e.name || e.message : "storage blocked");
  }
  return {
    ok: true,
    kv: {
      durable: true,
      getItem: (k) => ls.getItem(k),
      setItem: (k, v) => ls.setItem(k, v),
      removeItem: (k) => ls.removeItem(k),
    },
  };
}

/** Progress storage failed: the record could not be read, written or verified. Nothing more is sent. */
export class ProgressStorageError extends Error {
  constructor(
    message: string,
    /** Set when a transaction WAS sent but its hash could not be recorded. */
    readonly sentTxHash?: Hex,
  ) {
    super(message);
  }
}

export type StepStatus = "submitting" | "submitted" | "confirmed" | "reverted";
export interface StepRecord {
  status: StepStatus;
  txHash?: Hex;
  updatedAt: number;
}
export interface ProgressScope {
  chainId: number;
  owner: Address;
  /** The tenant's vault, or "deploy" for the vault deployment itself (no vault exists yet). */
  vault: Address | "deploy";
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const STATUSES: StepStatus[] = ["submitting", "submitted", "confirmed", "reverted"];

/**
 * Per (chain, Owner, vault) record of onboarding steps. Stores ONLY public metadata: chain id, Owner and
 * vault addresses, step ids, transaction hashes, status and timestamps. Never keys, seeds, tokens or any
 * wallet credential. A record is a pointer to a hash to check, never proof that something succeeded.
 */
export class ProgressStore {
  readonly key: string;
  constructor(
    private readonly kv: KV,
    readonly scope: ProgressScope,
    private readonly now: () => number = Date.now,
  ) {
    const vault = scope.vault === "deploy" ? "deploy" : getAddress(scope.vault).toLowerCase();
    this.key = `proofmeter.onboarding.v1:${scope.chainId}:${getAddress(scope.owner).toLowerCase()}:${vault}`;
  }
  /** True when the backing storage survives a reload. */
  get durable(): boolean {
    return this.kv.durable === true;
  }
  /**
   * Fails CLOSED: unreadable storage or a malformed record throws instead of looking like "nothing sent",
   * which would allow a duplicate transaction.
   */
  private read(): Record<string, StepRecord> {
    let raw: string | null;
    try {
      raw = this.kv.getItem(this.key);
    } catch (e) {
      throw new ProgressStorageError(
        `Cannot read saved transaction progress (${e instanceof Error ? e.message : e}).`,
      );
    }
    if (!raw) return {};
    const corrupt = () =>
      new ProgressStorageError(
        "Saved transaction progress is unreadable. Check your wallet's activity list, then reset the local record.",
      );
    let j: { v?: number; steps?: Record<string, StepRecord> };
    try {
      j = JSON.parse(raw);
    } catch {
      throw corrupt();
    }
    if (j?.v !== 1 || !j.steps || typeof j.steps !== "object") throw corrupt();
    const out: Record<string, StepRecord> = {};
    for (const [id, r] of Object.entries(j.steps)) {
      if (!STATUSES.includes(r?.status)) throw corrupt();
      if (r.txHash !== undefined && !HASH.test(r.txHash)) throw corrupt();
      out[id] = {
        status: r.status,
        updatedAt: Number(r.updatedAt) || 0,
        ...(r.txHash ? { txHash: r.txHash } : {}),
      };
    }
    return out;
  }
  /** Writes and reads back; throws ProgressStorageError unless the exact value was stored. */
  private write(steps: Record<string, StepRecord>): void {
    const s = this.scope;
    const value = JSON.stringify({
      v: 1,
      chainId: s.chainId,
      owner: getAddress(s.owner),
      vault: s.vault === "deploy" ? "deploy" : getAddress(s.vault),
      steps,
    });
    try {
      this.kv.setItem(this.key, value);
      if (this.kv.getItem(this.key) !== value) throw new Error("value not kept");
    } catch (e) {
      throw new ProgressStorageError(
        `Cannot save transaction progress (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
  }
  /** Removes the whole record (only after the Owner has checked their wallet's activity). */
  reset(): void {
    try {
      this.kv.removeItem(this.key);
    } catch (e) {
      throw new ProgressStorageError(`Cannot reset saved progress (${e instanceof Error ? e.message : e}).`);
    }
  }
  get(step: string): StepRecord | undefined {
    return this.read()[step];
  }
  all(): Record<string, StepRecord> {
    return this.read();
  }
  set(step: string, status: StepStatus, txHash?: Hex): void {
    const steps = this.read();
    const prev = steps[step];
    const hash = txHash ?? prev?.txHash;
    steps[step] = { status, updatedAt: this.now(), ...(hash ? { txHash: hash } : {}) };
    this.write(steps);
  }
  clear(step: string): void {
    const steps = this.read();
    delete steps[step];
    this.write(steps);
  }
}

export type TxState = "confirmed" | "reverted" | "pending" | "unknown";

/** On-chain state of a hash, read through the wallet's RPC. */
export async function txState(eth: Eip1193, hash: Hex): Promise<TxState> {
  const r = (await eth.request({ method: "eth_getTransactionReceipt", params: [hash] })) as {
    status?: string;
  } | null;
  if (r?.status === "0x1") return "confirmed";
  if (r?.status === "0x0") return "reverted";
  const t = await eth.request({ method: "eth_getTransactionByHash", params: [hash] });
  return t ? "pending" : "unknown";
}

/**
 * What may happen next for one step, from its record and the chain:
 *  ready     nothing recorded: the step may be sent
 *  pending   a submitted hash is not mined yet: do NOT send again
 *  done      the recorded hash is confirmed on chain
 *  retry     the recorded hash reverted: sending again needs an explicit retry
 *  unknown   the wallet was opened but no hash was recorded, or the hash is unknown to the node: the Owner
 *            must check their wallet activity and explicitly confirm before anything is sent again
 */
export type StepAction =
  | { kind: "ready" }
  | { kind: "pending"; txHash: Hex }
  | { kind: "done"; txHash: Hex }
  | { kind: "retry"; txHash?: Hex }
  | { kind: "unknown"; txHash?: Hex };

export async function resolveStep(eth: Eip1193, store: ProgressStore, step: string): Promise<StepAction> {
  const r = store.get(step);
  if (!r) return { kind: "ready" };
  if (r.status === "reverted") return { kind: "retry", ...(r.txHash ? { txHash: r.txHash } : {}) };
  if (!r.txHash) return { kind: "unknown" }; // "submitting": the wallet may or may not have sent it
  const s = await txState(eth, r.txHash);
  if (s === "confirmed") {
    if (r.status !== "confirmed") store.set(step, "confirmed");
    return { kind: "done", txHash: r.txHash };
  }
  if (s === "reverted") {
    store.set(step, "reverted");
    return { kind: "retry", txHash: r.txHash };
  }
  if (s === "pending") return { kind: "pending", txHash: r.txHash };
  return { kind: "unknown", txHash: r.txHash };
}

export class DuplicateSubmissionError extends Error {
  constructor(readonly action: StepAction) {
    super(
      action.kind === "pending"
        ? `This step was already submitted (${action.txHash}) and is still pending.`
        : action.kind === "done"
          ? "This step is already confirmed on chain."
          : action.kind === "retry"
            ? "The previous attempt reverted; choose Retry explicitly."
            : "A previous attempt may have been sent. Check your wallet activity before trying again.",
    );
  }
}

/**
 * Sends one step at most once. Order: resolve the stored record against the chain, refuse duplicates,
 * check the Owner and chain, record "submitting", open the wallet, record the hash immediately, then wait
 * for the receipt. A wallet rejection (EIP-1193 code 4001: nothing was sent) clears the record.
 */
export async function submitStep(p: {
  eth: Eip1193;
  ctx: OwnerContext;
  store: ProgressStore;
  tx: PlannedTx;
  legacy: boolean;
  /** Required to send again after a reverted attempt. */
  allowRetry?: boolean;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<{ txHash: Hex; state: TxState }> {
  if (!p.store.durable)
    throw new ProgressStorageError("Durable progress storage is unavailable; no transaction is sent.");
  const prior = await resolveStep(p.eth, p.store, p.tx.id);
  if (!(prior.kind === "ready" || (prior.kind === "retry" && p.allowRetry)))
    throw new DuplicateSubmissionError(prior);
  await assertOwnerContext(p.eth, p.ctx); // fail before recording anything when the wallet is wrong
  p.store.set(p.tx.id, "submitting");
  let hash: Hex;
  try {
    hash = await guardedSend(p.eth, p.ctx, p.tx, p.legacy); // re-checks account + chain right before the call
  } catch (e) {
    if (e instanceof WalletMismatchError || (e as { code?: number }).code === 4001) p.store.clear(p.tx.id);
    throw e; // any other failure stays "submitting" (unknown) until the Owner confirms
  }
  try {
    p.store.set(p.tx.id, "submitted", hash);
  } catch {
    // The transaction WAS sent; the record could not be updated. Surface the hash and stop: the UI must
    // not offer this (or any) step again until the Owner has checked it.
    throw new ProgressStorageError(
      `Your transaction was sent (${hash}) but its record could not be saved. Do not send it again; check it in your wallet.`,
      hash,
    );
  }
  const state = await waitForState(p.eth, hash, p.pollMs ?? 3000, p.timeoutMs ?? 180_000);
  if (state === "confirmed") p.store.set(p.tx.id, "confirmed");
  if (state === "reverted") p.store.set(p.tx.id, "reverted");
  return { txHash: hash, state };
}

async function waitForState(eth: Eip1193, hash: Hex, pollMs: number, timeoutMs: number): Promise<TxState> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await txState(eth, hash);
    if (s === "confirmed" || s === "reverted" || Date.now() >= end) return s;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** The Owner checked their wallet and confirms the unknown attempt was NOT sent: allow a fresh attempt. */
export function acknowledgeNotSent(store: ProgressStore, step: string): void {
  store.clear(step);
}

// ------------------------------------------------------------------ D3: chain-state reconciliation
export interface PolicyChainView {
  allowance(): Promise<bigint>;
  vaultTokenBalance(): Promise<bigint>;
  ownerCap(): Promise<bigint>;
  velocity(): Promise<{ cap: bigint; halfLife: bigint }>;
  session(): Promise<{ generation: bigint; revoked: boolean }>;
}

export interface PolicyTargets {
  session: Address;
  depositRaw: bigint;
  ownerCapRaw: bigint;
  velocityCapRaw: bigint;
  halfLifeSec: bigint;
}

/**
 * Which policy steps the CHAIN already shows as done. Used before offering any step, so a reload, cleared
 * storage or another device can never repeat approve or deposit.
 */
export async function policyDoneOnChain(view: PolicyChainView, t: PolicyTargets): Promise<Set<string>> {
  const done = new Set<string>();
  const [allowance, balance, cap, vel, sess] = await Promise.all([
    view.allowance(),
    view.vaultTokenBalance(),
    view.ownerCap(),
    view.velocity(),
    view.session(),
  ]);
  if (balance >= t.depositRaw) {
    done.add("deposit");
    done.add("approve"); // the deposit has happened: approving again would only add a stray allowance
  } else if (allowance >= t.depositRaw) done.add("approve");
  if (cap === t.ownerCapRaw) done.add("ownerCap");
  if (vel.cap === t.velocityCapRaw && vel.halfLife === t.halfLifeSec) done.add("velocity");
  if (sess.generation > 0n && !sess.revoked) done.add(createSessionStepId(t.session));
  if (sess.generation > 0n && sess.revoked)
    throw new Error(
      "This session address was already used and revoked on this vault; create a new session key.",
    );
  return done;
}

export interface PolicyStepStatus {
  tx: PlannedTx;
  action: StepAction | { kind: "done_on_chain" };
}

/**
 * The status of every planned step, in order. The next step to offer is the first "ready" (or "retry")
 * one, and only when no earlier step is pending or unknown.
 */
export async function policyStatus(
  eth: Eip1193,
  store: ProgressStore,
  txs: PlannedTx[],
  doneOnChain: Set<string>,
): Promise<{ steps: PolicyStepStatus[]; next?: PolicyStepStatus; blockedBy?: PolicyStepStatus }> {
  const steps: PolicyStepStatus[] = [];
  for (const tx of txs) {
    const a = await resolveStep(eth, store, tx.id);
    steps.push({
      tx,
      action: doneOnChain.has(tx.id) && a.kind !== "pending" ? { kind: "done_on_chain" } : a,
    });
  }
  for (const s of steps) {
    const k = s.action.kind;
    if (k === "done" || k === "done_on_chain") continue;
    if (k === "pending" || k === "unknown") return { steps, blockedBy: s };
    return { steps, next: s };
  }
  return { steps };
}
