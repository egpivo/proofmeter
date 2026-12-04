import { getAddress, type Hex, isHex } from "viem";
import { z } from "zod";

/**
 * Bounded, read-only Blockscout API v2 adapter (H5). It talks to ONE pinned HTTPS origin, refuses redirects,
 * enforces a timeout and a response-size limit, follows pagination only up to a fixed page count, and
 * validates every field it returns. Explorer data is an independent observation, never an authority.
 */

export type ExplorerErrorKind =
  /** 404: not indexed (yet) or unknown. Never proof that a payment failed. */
  | "not_found"
  /** Timeout, network error, 429 or 5xx: temporary. */
  | "unavailable"
  /** More pages than the bound allows: evidence incomplete. */
  | "incomplete"
  /** 4xx other than 404/429 for a well-formed request: protocol or configuration problem. */
  | "invalid_request"
  /** Body is not the expected schema, not JSON, or contains malformed values. */
  | "malformed"
  /** 3xx: the pinned origin tried to send us elsewhere. */
  | "redirect"
  /** Body larger than the configured limit. */
  | "oversize";

export class ExplorerError extends Error {
  constructor(
    readonly kind: ExplorerErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ExplorerError";
  }
}

/** Temporary or incomplete evidence: wait and ask again. Every other kind fails closed. */
export const EXPLORER_TEMPORARY_KINDS: ReadonlySet<ExplorerErrorKind> = new Set([
  "not_found",
  "unavailable",
  "incomplete",
]);

export interface ExplorerOptions {
  /** HTTPS origin only, e.g. https://explorer-test.qday.info (no path, query, credentials). */
  origin: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxPages?: number;
}

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const hexData = z.string().refine((v) => isHex(v, { strict: true }) && v.length % 2 === 0, "hex data");
const addr = z.string().transform((v, ctx) => {
  try {
    return getAddress(v);
  } catch {
    ctx.addIssue({ code: "custom", message: "address" });
    return z.NEVER;
  }
});
const uintStr = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .transform((v) => BigInt(v));
const nat = z.number().int().nonnegative();
const pageParams = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).nullable();

const TxSchema = z.object({
  hash: hex32,
  status: z.enum(["ok", "error"]).nullable(),
  result: z.string(),
  block_number: nat.nullable(),
  from: z.object({ hash: addr }),
  to: z.object({ hash: addr }).nullable(),
});

const LogSchema = z.object({
  address: z.object({ hash: addr }),
  index: nat,
  // Blockscout pads topics to four entries with null; only TRAILING nulls are padding.
  topics: z.array(hex32.nullable()).max(4),
  data: hexData,
  block_number: nat,
  block_hash: hex32,
  transaction_hash: hex32,
});
const LogsPageSchema = z.object({ items: z.array(LogSchema), next_page_params: pageParams });

const TransferSchema = z.object({
  from: z.object({ hash: addr }),
  to: z.object({ hash: addr }),
  token: z
    .object({ address_hash: addr.optional(), address: addr.optional() })
    .refine((t) => (t.address_hash ?? t.address) !== undefined, "token address"),
  total: z.object({ value: uintStr }),
  log_index: nat,
  block_number: nat,
  block_hash: hex32,
  transaction_hash: hex32,
});
const TransfersPageSchema = z.object({ items: z.array(TransferSchema), next_page_params: pageParams });

const BlockSchema = z.object({ height: nat, hash: hex32 });

export interface ExplorerTx {
  hash: Hex;
  status: "ok" | "error" | null;
  result: string;
  blockNumber: bigint | null;
  from: `0x${string}`;
  to: `0x${string}` | null;
}
export interface ExplorerLog {
  address: `0x${string}`;
  logIndex: number;
  /** Trailing null padding removed; a null anywhere else is rejected as malformed. */
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  txHash: Hex;
}
export interface ExplorerTransfer {
  token: `0x${string}`;
  from: `0x${string}`;
  to: `0x${string}`;
  valueRaw: bigint;
  logIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
  txHash: Hex;
}
export interface ExplorerBlock {
  number: bigint;
  hash: Hex;
}

/** The read surface H5 needs. Implemented by the Blockscout adapter; tests may substitute it. */
export interface SettlementExplorer {
  readonly origin: string;
  readonly adapter: string;
  transaction(hash: Hex): Promise<ExplorerTx>;
  logs(hash: Hex): Promise<ExplorerLog[]>;
  tokenTransfers(hash: Hex): Promise<ExplorerTransfer[]>;
  block(n: bigint): Promise<ExplorerBlock>;
}

export function normalizeTopics(topics: (string | null)[]): Hex[] {
  let end = topics.length;
  while (end > 0 && topics[end - 1] === null) end--;
  const kept = topics.slice(0, end);
  if (kept.some((t) => t === null))
    throw new ExplorerError("malformed", "null topic before a non-null topic");
  return kept.map((t) => (t as string).toLowerCase() as Hex);
}

export function pinnedExplorerOrigin(origin: string): string {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new Error("explorer origin is not a URL");
  }
  if (u.protocol !== "https:") throw new Error("explorer origin must be https");
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== ""))
    throw new Error("explorer origin must be a bare origin (no path, query, fragment or credentials)");
  return u.origin;
}

export class BlockscoutExplorer implements SettlementExplorer {
  readonly origin: string;
  readonly adapter = "blockscout-api-v2";
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxPages: number;

  constructor(o: ExplorerOptions) {
    this.origin = pinnedExplorerOrigin(o.origin);
    // Never store the global fetch as a method: `this.f(...)` would call it with `this` = the explorer, which
    // Cloudflare Workers reject ("Illegal invocation"); Node tolerates it. Call it through a plain function.
    this.f = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = o.timeoutMs ?? 5_000;
    this.maxBytes = o.maxBytes ?? 256 * 1024;
    this.maxPages = o.maxPages ?? 3;
  }

  private async get(path: string, query?: Record<string, string>): Promise<unknown> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new ExplorerError("invalid_request", "path left the pinned origin");
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.f(url, {
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ExplorerError("unavailable", `request failed: ${e instanceof Error ? e.name : "error"}`);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
      throw new ExplorerError("redirect", `redirect (${res.status}) refused`);
    if (res.status === 404) throw new ExplorerError("not_found", "404");
    if (res.status === 429 || res.status >= 500) throw new ExplorerError("unavailable", `http ${res.status}`);
    if (res.status !== 200) throw new ExplorerError("invalid_request", `http ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > this.maxBytes) throw new ExplorerError("oversize", `content-length ${declared}`);
    let text: string;
    try {
      text = await readBounded(res, this.maxBytes);
    } catch (e) {
      if (e instanceof ExplorerError) throw e;
      throw new ExplorerError("unavailable", "body read failed");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new ExplorerError("malformed", "body is not JSON");
    }
  }

  private parse<T extends z.ZodType>(schema: T, body: unknown, what: string): z.output<T> {
    const r = schema.safeParse(body);
    if (!r.success)
      throw new ExplorerError("malformed", `${what}: ${r.error.issues[0]?.path.join(".") ?? "schema"}`);
    return r.data;
  }

  private async paged<
    T extends z.ZodType<{ items: unknown[]; next_page_params: Record<string, unknown> | null }>,
  >(path: string, schema: T, what: string): Promise<z.output<T>["items"]> {
    const items: unknown[] = [];
    let query: Record<string, string> | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const p = this.parse(schema, await this.get(path, query), what);
      items.push(...p.items);
      if (p.next_page_params === null) return items as z.output<T>["items"];
      query = Object.fromEntries(Object.entries(p.next_page_params).map(([k, v]) => [k, String(v)]));
    }
    throw new ExplorerError("incomplete", `${what}: more than ${this.maxPages} page(s)`);
  }

  async transaction(hash: Hex): Promise<ExplorerTx> {
    const t = this.parse(TxSchema, await this.get(`/api/v2/transactions/${hash}`), "transaction");
    return {
      hash: t.hash.toLowerCase() as Hex,
      status: t.status,
      result: t.result,
      blockNumber: t.block_number === null ? null : BigInt(t.block_number),
      from: t.from.hash,
      to: t.to?.hash ?? null,
    };
  }

  async logs(hash: Hex): Promise<ExplorerLog[]> {
    const items = await this.paged(`/api/v2/transactions/${hash}/logs`, LogsPageSchema, "logs");
    return items.map((l) => ({
      address: l.address.hash,
      logIndex: l.index,
      topics: normalizeTopics(l.topics),
      data: l.data.toLowerCase() as Hex,
      blockNumber: BigInt(l.block_number),
      blockHash: l.block_hash.toLowerCase() as Hex,
      txHash: l.transaction_hash.toLowerCase() as Hex,
    }));
  }

  async tokenTransfers(hash: Hex): Promise<ExplorerTransfer[]> {
    const items = await this.paged(
      `/api/v2/transactions/${hash}/token-transfers`,
      TransfersPageSchema,
      "token-transfers",
    );
    return items.map((t) => ({
      token: (t.token.address_hash ?? t.token.address) as `0x${string}`,
      from: t.from.hash,
      to: t.to.hash,
      valueRaw: t.total.value,
      logIndex: t.log_index,
      blockNumber: BigInt(t.block_number),
      blockHash: t.block_hash.toLowerCase() as Hex,
      txHash: t.transaction_hash.toLowerCase() as Hex,
    }));
  }

  async block(n: bigint): Promise<ExplorerBlock> {
    const b = this.parse(BlockSchema, await this.get(`/api/v2/blocks/${n.toString()}`), "block");
    return { number: BigInt(b.height), hash: b.hash.toLowerCase() as Hex };
  }
}

async function readBounded(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new ExplorerError("oversize", `body exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
