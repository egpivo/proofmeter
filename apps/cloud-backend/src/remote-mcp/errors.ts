/**
 * Typed outward errors for the remote HTTP path. `code` and `status` are safe to return; `internal` is
 * logged only and never serialized to the client (no paths, RPC URLs or stack traces leave the process).
 */
export class RemoteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly internal?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(code);
    this.name = "RemoteError";
  }
}

export const unavailable = (internal: string) => new RemoteError(503, "temporarily_unavailable", internal);
