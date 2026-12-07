/**
 * Revoke operations, owned by the vault Dashboard (not by the Sessions section), so a revoke in progress keeps
 * its state while the Owner moves between sections. In memory only: a page reload forgets the operation (the
 * on-chain session status, re-read from /ops, stays the source of truth).
 *
 * Lifecycle per session: wallet -> pending -> confirmed | reverted, with side exits cancelled / failed (nothing
 * was sent) and unknown (sent, but no receipt yet; never reported as failed, and never re-sendable).
 */
import { explorerTxUrl } from "@proofmeter/shared";
import { useCallback, useRef, useState } from "react";
import type { Address, Hex } from "viem";
import {
  isUserRejection,
  type RevokeReceipt,
  revokeWithInjectedWallet,
  waitForRevokeReceipt,
} from "./revoke.js";

export type RevokePhase =
  | "wallet"
  | "pending"
  | "unknown"
  | "confirmed"
  | "reverted"
  | "cancelled"
  | "failed"
  | "replaced";

export interface RevokeOp {
  session: Address;
  label: string;
  phase: RevokePhase;
  txHash?: Hex;
  txUrl?: string;
  message?: string;
  /** "replaced": the same-nonce transaction that landed instead (e.g. a wallet "Cancel"). */
  replacedBy?: Hex;
  /** Tenant registry record after a confirmed revoke (only when the Dashboard records revocations). */
  record?: "recording" | "recorded" | "failed";
  recordError?: string;
}

/** Phases in which another revoke for the same session must not start. */
export const REVOKE_IN_FLIGHT: ReadonlySet<RevokePhase> = new Set(["wallet", "pending", "unknown"]);

export interface RevokeNetwork {
  vault: string;
  chainId: number;
  explorerUrl?: string;
}

export interface RevokeDeps {
  send: typeof revokeWithInjectedWallet;
  wait: (txHash: Hex) => Promise<RevokeReceipt>;
  confirm: (message: string) => boolean;
}

const defaultDeps: RevokeDeps = {
  send: revokeWithInjectedWallet,
  wait: waitForRevokeReceipt,
  confirm: (m) => window.confirm(m),
};

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface RevokeOps {
  ops: Record<string, RevokeOp>;
  start: (s: { address: string; label: string }, net: RevokeNetwork) => void;
  /** Re-reads the receipt of a sent revoke whose outcome is unknown. Never sends a new transaction. */
  recheck: (session: string) => void;
}

export function useRevokeOps(p: {
  refresh: () => void;
  onRevoked?: (session: Address) => Promise<void>;
  deps?: Partial<RevokeDeps>;
}): RevokeOps {
  const [ops, setOps] = useState<Record<string, RevokeOp>>({});
  // Synchronous guard: set before the first await, so a second click in the same tick is refused even before
  // React re-renders the disabled button.
  const busy = useRef(new Set<string>());
  const txOf = useRef(new Map<string, Hex>());
  const waiting = useRef(new Set<string>());
  const explorerOf = useRef(new Map<string, string | undefined>());
  const latest = useRef(p);
  latest.current = p;
  const deps = useCallback((): RevokeDeps => ({ ...defaultDeps, ...latest.current.deps }), []);
  const put = useCallback(
    (k: string, patch: Partial<RevokeOp>) =>
      setOps((o) => ({ ...o, [k]: { ...(o[k] as RevokeOp), ...patch } })),
    [],
  );

  const follow = useCallback(
    async (k: string, session: Address, txHash: Hex) => {
      let receipt: RevokeReceipt;
      waiting.current.add(k);
      try {
        receipt = await deps().wait(txHash);
      } catch (e) {
        waiting.current.delete(k);
        // Timeout or RPC error: the transaction may still land. Keep the guard and the hash.
        put(k, { phase: "unknown", message: msg(e) });
        return;
      }
      waiting.current.delete(k);
      busy.current.delete(k);
      txOf.current.delete(k);
      if (receipt.status === "replaced") {
        put(k, { phase: "replaced", replacedBy: receipt.txHash });
        latest.current.refresh();
        return;
      }
      if (receipt.txHash.toLowerCase() !== txHash.toLowerCase())
        put(k, {
          txHash: receipt.txHash,
          txUrl: explorerTxUrl({ explorerUrl: explorerOf.current.get(k) }, receipt.txHash),
        });
      if (receipt.status === "reverted") {
        put(k, { phase: "reverted" });
        latest.current.refresh();
        return;
      }
      put(k, { phase: "confirmed" });
      latest.current.refresh();
      const onRevoked = latest.current.onRevoked;
      if (!onRevoked) return;
      put(k, { record: "recording" });
      try {
        await onRevoked(session);
        put(k, { record: "recorded" });
      } catch (e) {
        put(k, { record: "failed", recordError: msg(e) });
      }
      latest.current.refresh();
    },
    [put, deps],
  );

  const start = useCallback(
    (s: { address: string; label: string }, net: RevokeNetwork) => {
      const k = s.address.toLowerCase();
      if (busy.current.has(k)) return;
      busy.current.add(k);
      const session = s.address as Address;
      setOps((o) => ({ ...o, [k]: { session, label: s.label, phase: "wallet" } }));
      void (async () => {
        let txHash: Hex;
        try {
          ({ txHash } = await deps().send({
            vault: net.vault as Address,
            session,
            sessionLabel: s.label,
            expectedChainId: net.chainId,
            confirm: deps().confirm,
          }));
        } catch (e) {
          busy.current.delete(k);
          put(
            k,
            isUserRejection(e)
              ? { phase: "cancelled", message: "You cancelled the revoke. Nothing was sent." }
              : { phase: "failed", message: `Revoke not sent: ${msg(e)}` },
          );
          return;
        }
        txOf.current.set(k, txHash);
        explorerOf.current.set(k, net.explorerUrl);
        put(k, { phase: "pending", txHash, txUrl: explorerTxUrl(net, txHash) });
        await follow(k, session, txHash);
      })();
    },
    [put, follow, deps],
  );

  const recheck = useCallback(
    (session: string) => {
      const k = session.toLowerCase();
      const txHash = txOf.current.get(k);
      if (!txHash || waiting.current.has(k)) return;
      put(k, { phase: "pending", message: undefined });
      void follow(k, session as Address, txHash);
    },
    [put, follow],
  );

  return { ops, start, recheck };
}
