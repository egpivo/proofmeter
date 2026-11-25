import type { AbiEvent, Address, Log, PublicClient } from "viem";

export interface ChunkOptions {
  fromBlock: bigint;
  toBlock: bigint;
  /** Aevum rejects eth_getLogs ranges above 1,000 blocks. */
  chunkSize?: bigint;
  retries?: number;
  retryDelayMs?: number;
  onChunk?: (from: bigint, to: bigint, logs: Log[]) => void | Promise<void>;
}

/** Inclusive ranges of at most `chunkSize` blocks. */
export function blockRanges(from: bigint, to: bigint, chunkSize = 1000n): Array<[bigint, bigint]> {
  if (chunkSize <= 0n) throw new Error("chunkSize must be positive");
  const out: Array<[bigint, bigint]> = [];
  for (let start = from; start <= to; start += chunkSize) {
    const end = start + chunkSize - 1n < to ? start + chunkSize - 1n : to;
    out.push([start, end]);
  }
  return out;
}

export async function withRetry<T>(fn: () => Promise<T>, retries = 3, delayMs = 250): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs * 2 ** i));
    }
  }
  throw lastErr;
}

/** Chunked eth_getLogs for several events of one contract. Calls onChunk after each chunk (for checkpoints). */
export async function getLogsChunked(
  client: PublicClient,
  address: Address,
  events: readonly AbiEvent[],
  opts: ChunkOptions,
): Promise<Log[]> {
  const all: Log[] = [];
  for (const [from, to] of blockRanges(opts.fromBlock, opts.toBlock, opts.chunkSize ?? 1000n)) {
    const logs = await withRetry(
      () => client.getLogs({ address, events, fromBlock: from, toBlock: to }),
      opts.retries ?? 3,
      opts.retryDelayMs ?? 250,
    );
    all.push(...(logs as Log[]));
    await opts.onChunk?.(from, to, logs as Log[]);
  }
  return all;
}
