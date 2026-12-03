/**
 * Maps one registration request to a watcher outcome. The server re-verifies T5 and the deployment and is
 * the only authority; this only decides whether to keep waiting, retry later, or stop and explain.
 */
import type { Hex } from "viem";
import type { RegisterResult } from "./finality.js";
import { type Me, type TenantApi, TenantApiError } from "./tenantApi.js";

/** Codes meaning "this deployment is (probably) already registered": confirmed against /api/me. */
const ALREADY = new Set(["vault_already_registered", "deploy_tx_already_registered"]);

export function createRegister(api: TenantApi, onRegistered: () => void) {
  return async (hash: Hex): Promise<RegisterResult> => {
    try {
      await api.post("/api/onboarding/vault", { deployTx: hash });
    } catch (e) {
      if (!(e instanceof TenantApiError)) return "unavailable"; // network error
      if (e.code === "deploy_not_confirmed") return "not_final"; // server T5: keep waiting
      if (e.status >= 500 || e.status === 429) return "unavailable"; // temporary: retry with backoff
      if (ALREADY.has(e.code)) {
        // e.g. another tab registered it first: success only if it is THIS tenant's vault from THIS tx
        let me: Me;
        try {
          me = await api.get<Me>("/api/me");
        } catch {
          return "unavailable";
        }
        if (me.vault?.deployTx?.toLowerCase() === hash.toLowerCase()) {
          onRegistered();
          return "registered";
        }
      }
      throw e; // permanent (identity/runtime/deployer mismatch, ownership, ...): stop and show the reason
    }
    onRegistered();
    return "registered";
  };
}
