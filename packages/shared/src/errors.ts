import { BaseError, ContractFunctionRevertedError } from "viem";

/** Custom-error name from a viem contract error (e.g. "VelocityCapExceeded"), or undefined. */
export function revertErrorName(err: unknown): string | undefined {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.signature ?? undefined;
  }
  return undefined;
}

/** Error text safe for logs/tool output: one line, no stack, bounded length. */
export function safeMessage(err: unknown): string {
  const name = revertErrorName(err);
  if (name) return `reverted: ${name}`;
  const msg = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return msg.split("\n")[0]?.slice(0, 300) ?? "error";
}
