/** Tenant API client. Every call carries the Auth0 access token; the server derives the tenant from it. */
export interface TenantApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: Record<string, unknown>): Promise<T>;
}

export class TenantApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${code} (HTTP ${status})`);
  }
}

export function tenantApi(base: string, getToken: () => Promise<string>): TenantApi {
  const call = async <T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await getToken()}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) throw new TenantApiError(r.status, j.error ?? "request_failed");
    return j as T;
  };
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b) };
}

export interface Me {
  /** "viewer": a read-only principal (TENANT_VIEWERS) observing one vault; it has no tenant or onboarding. */
  role?: "owner" | "viewer";
  tenant: { tenantId: string; ownerAddress: string | null } | null;
  vault: {
    address: string;
    deployTx?: string;
    deployBlock?: string;
    ownerAddress?: string;
    /** Set when the deployment failed re-verification (hosted sessions are then paused). */
    suspended?: string | null;
  } | null;
  sessions: Array<{ address: string; runtime: string; revokedAt: number | null }>;
  onboardingStep: "prove_owner" | "deploy_vault" | "create_session" | "ready" | "viewer";
  chainId: number;
}
