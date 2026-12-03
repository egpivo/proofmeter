/**
 * Read-only status of a submitted vault deployment while it waits for T5 finality.
 *
 * This view only informs the Owner and decides when it is worth ASKING the Tenant API to register. The
 * server re-verifies everything (T5 finality, canonical block hash, runtime, deployer) and stays the only
 * authority. The view never sends a transaction.
 *
 * Mirrors packages/tenant/src/vault-verify.ts `finalBlock` with DEFAULT_FINALITY (an integration test
 * fails if they drift): the deploy block must be at or below BOTH the first supported tag
 * ("finalized", then "safe") and head - (CONFIRMATIONS - 1). A finalized tag that is behind only delays
 * readiness; confirmation count alone is never enough while a tag is supported.
 */
import type { Hex } from "viem";

/** Minimal EIP-1193 shape (own type: keeps this module free of DOM dependencies). */
interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export const FINALITY_TAGS = ["finalized", "safe"] as const;
export const FINALITY_CONFIRMATIONS = 12;
/** A finalized block older than this is shown as "finality delayed" (display only; never changes rules). */
export const FINALITY_DELAYED_AFTER_SEC = 2 * 60 * 60;

export type DeploymentState =
  | "submitted" // no receipt yet
  | "reverted" // receipt status 0: the deployment failed (a new deployment is the Owner's explicit choice)
  | "confirmed" // receipt ok, fewer than CONFIRMATIONS blocks on top
  | "awaiting_finality" // confirmations reached, the finality tag is still below the deploy block
  | "finality_delayed" // as awaiting_finality, but the finality tag has not advanced for a long time
  | "ready"; // T5 threshold met: registration may be requested

export interface BlockRef {
  number: bigint;
  timestamp: number;
}

export interface DeploymentProgress {
  state: DeploymentState;
  txHash: Hex;
  contract?: Hex;
  deployBlock?: bigint;
  head: bigint;
  safe?: BlockRef;
  finalized?: BlockRef;
  /** The tag T5 uses: finalized if supported, else safe, else none (confirmation floor only). */
  finalityTag?: "finalized" | "safe";
  /** Blocks the finality reference still has to advance (0 when ready). */
  remaining?: bigint;
  /** Seconds since the finality reference block was produced. */
  finalityAgeSec?: number;
  checkedAt: number;
}

type RawBlock = { number?: string | null; timestamp?: string } | null;

/**
 * Same classification as packages/tenant/src/vault-verify.ts `isUnsupportedBlockTagError` (an integration
 * test checks parity): only a JSON-RPC error saying the tag itself is unsupported falls through to the next
 * tag. A timeout, HTTP 429/5xx or any transport failure is "RPC temporarily unavailable", never a weaker rule.
 */
export function isUnsupportedBlockTagError(e: unknown): boolean {
  // Walk the WHOLE cause chain: any HTTP status anywhere (429, 503, ...) means transport trouble, never
  // evidence about the tag. Otherwise only the INNERMOST JSON-RPC error object (numeric code) is judged,
  // by its explicit text alone; a code by itself (-32601 / -32602) is never evidence.
  let innermost: { details?: unknown; message?: unknown } | undefined;
  for (let cur: unknown = e, depth = 0; cur && typeof cur === "object"; depth++) {
    if (depth >= 16) return false; // pathological chain: no decision
    const x = cur as {
      code?: unknown;
      status?: unknown;
      details?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (x.status !== undefined) return false;
    if (typeof x.code === "number") innermost = x;
    cur = x.cause;
  }
  if (!innermost) return false;
  const text = `${typeof innermost.details === "string" ? innermost.details : ""} ${typeof innermost.message === "string" ? innermost.message : ""}`;
  return UNSUPPORTED_TAG_TEXT.test(text);
}
/** Explicit "this block tag is not supported" wording only. "block not found", "invalid params" etc. are not. */
const UNSUPPORTED_TAG_TEXT =
  /\b(unsupported|not supported)\b.*\b(block tag|finalized|safe)\b|\b(block tag|finalized|safe)\b.*\b(unsupported|not supported)\b|\binvalid block tag\b/i;

async function block(eth: Eip1193, tag: string): Promise<BlockRef | undefined> {
  let b: RawBlock;
  try {
    b = (await eth.request({ method: "eth_getBlockByNumber", params: [tag, false] })) as RawBlock;
  } catch (e) {
    if (isUnsupportedBlockTagError(e)) return undefined; // tag unsupported: try the next tag
    throw e; // transient: the caller shows "RPC temporarily unavailable"
  }
  // null / malformed is NOT "unsupported" (same as the server): unavailable, never a fallback
  if (!b || typeof b.number !== "string" || typeof b.timestamp !== "string")
    throw new Error(`${tag} block missing or malformed in response`);
  return { number: BigInt(b.number), timestamp: Number(BigInt(b.timestamp ?? "0x0")) };
}

/**
 * One read of the deployment's status. Throws on RPC failure (the caller shows "temporarily unavailable"
 * and keeps the last known status); an RPC error never becomes a failed deployment.
 */
export async function readDeploymentProgress(
  eth: Eip1193,
  txHash: Hex,
  nowMs: number = Date.now(),
): Promise<DeploymentProgress> {
  const receipt = (await eth.request({ method: "eth_getTransactionReceipt", params: [txHash] })) as {
    status?: string;
    blockNumber?: string;
    contractAddress?: Hex | null;
  } | null;
  const headHex = (await eth.request({ method: "eth_blockNumber" })) as string;
  const head = BigInt(headHex);
  const finalized = await block(eth, "finalized");
  // with finalized available, "safe" is display-only (T5 never consults it): its failure changes nothing
  const safe = finalized ? await block(eth, "safe").catch(() => undefined) : await block(eth, "safe");
  const base = {
    txHash,
    head,
    checkedAt: nowMs,
    ...(safe ? { safe } : {}),
    ...(finalized ? { finalized } : {}),
  };
  if (!receipt?.status || !receipt.blockNumber) return { ...base, state: "submitted" };
  const deployBlock = BigInt(receipt.blockNumber);
  const contract = receipt.contractAddress ?? undefined;
  const withDeploy = { ...base, deployBlock, ...(contract ? { contract } : {}) };
  if (receipt.status !== "0x1") return { ...withDeploy, state: "reverted" };

  const floor = head - BigInt(FINALITY_CONFIRMATIONS - 1);
  const ref = finalized ?? safe;
  const finalityTag: DeploymentProgress["finalityTag"] = finalized ? "finalized" : safe ? "safe" : undefined;
  // a finality tag above head is an inconsistent answer: fail closed, exactly as the server does
  if (ref && ref.number > head) throw new Error(`${finalityTag} block is above head`);
  const tagNumber = ref?.number;
  // bigint: Math.min does not apply
  const minB = (a: bigint, b: bigint) => (a < b ? a : b);
  const threshold = tagNumber === undefined ? floor : minB(tagNumber, floor);
  const finalityAgeSec = ref ? Math.max(0, Math.floor(nowMs / 1000) - ref.timestamp) : undefined;
  const info = {
    ...withDeploy,
    ...(finalityTag ? { finalityTag } : {}),
    ...(finalityAgeSec !== undefined ? { finalityAgeSec } : {}),
  };
  if (deployBlock <= threshold) return { ...info, state: "ready", remaining: 0n };
  if (deployBlock > floor) return { ...info, state: "confirmed", remaining: deployBlock - floor };
  const remaining = tagNumber === undefined ? deployBlock : deployBlock - tagNumber;
  const delayed = finalityAgeSec !== undefined && finalityAgeSec > FINALITY_DELAYED_AFTER_SEC;
  return { ...info, state: delayed ? "finality_delayed" : "awaiting_finality", remaining };
}

/** 30 s normally, 60 s while finality is delayed, 30 s → 60 s backoff on RPC errors. */
export function nextPollMs(p: { failures: number; state?: DeploymentState }): number {
  if (p.failures > 0) return Math.min(60_000, 30_000 * 2 ** (p.failures - 1));
  return p.state === "finality_delayed" ? 60_000 : 30_000;
}

/** registered; not_final (server says T5 not met yet); unavailable (Tenant API unreachable or 5xx). */
export type RegisterResult = "registered" | "not_final" | "unavailable";

export interface WatcherView {
  progress?: DeploymentProgress;
  rpcUnavailable: boolean;
  registered: boolean;
  /** A registration error that is not "not final yet" (e.g. invalid deployment); polling stops. */
  error?: string;
}

/**
 * Polls one deployment until it is registered. Survives reloads because it is recreated from the persisted
 * transaction hash. Only reads the chain and, once the T5 threshold is met, asks the server to register;
 * the server re-checks T5 and answers "not final" if the client was wrong.
 */
export class DeploymentWatcher {
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private inFlight: Promise<void> | undefined;
  view: WatcherView = { rpcUnavailable: false, registered: false };

  constructor(
    private readonly p: {
      eth: Eip1193;
      txHash: Hex;
      register: (txHash: Hex) => Promise<RegisterResult>;
      onChange: (v: WatcherView) => void;
      now?: () => number;
      setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
    },
  ) {}

  start(): void {
    void this.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) (this.p.clearTimer ?? clearTimeout)(this.timer);
    this.timer = undefined;
  }

  /** Manual or scheduled check; concurrent calls share one check. */
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.inFlight ??= this.check().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private emit(v: Partial<WatcherView>) {
    this.view = { ...this.view, ...v };
    if (!this.stopped) this.p.onChange(this.view);
  }

  private schedule() {
    if (this.stopped || this.view.registered || this.view.error) return;
    if (this.view.progress?.state === "reverted") return;
    if (this.timer !== undefined) (this.p.clearTimer ?? clearTimeout)(this.timer);
    const ms = nextPollMs({
      failures: this.failures,
      ...(this.view.progress ? { state: this.view.progress.state } : {}),
    });
    this.timer = (this.p.setTimer ?? setTimeout)(() => {
      this.timer = undefined;
      void this.refresh();
    }, ms);
  }

  private async check(): Promise<void> {
    let progress: DeploymentProgress;
    try {
      progress = await readDeploymentProgress(this.p.eth, this.p.txHash, (this.p.now ?? Date.now)());
    } catch {
      this.failures++;
      this.emit({ rpcUnavailable: true }); // keep the last known progress; never a failed deployment
      this.schedule();
      return;
    }
    this.failures = 0;
    this.emit({ progress, rpcUnavailable: false });
    if (progress.state === "ready") {
      try {
        const r = await this.p.register(this.p.txHash);
        if (r === "registered") {
          this.emit({ registered: true });
          return;
        }
        if (r === "unavailable") this.failures++;
      } catch (e) {
        this.emit({ error: e instanceof Error ? e.message : String(e) });
        return;
      }
    }
    this.schedule();
  }
}
