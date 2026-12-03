import { type Address, getAddress, isAddress } from "viem";

/**
 * Read-only viewers (e.g. hackathon judges): a verified Auth0 principal `iss|sub` mapped to ONE registered
 * vault it may observe. A viewer can only read GET /api/me and GET /ops/*; every onboarding, session,
 * revoke and descriptor route is refused. It never becomes a tenant and never holds Owner privileges.
 *
 * TENANT_VIEWERS format: `<iss|sub>=<0xVault>` entries separated by `;`, e.g.
 *   https://example.auth0.com/|auth0|abc123=0x1B4e…;https://example.auth0.com/|auth0|def456=0x1B4e…
 */
export type Viewers = ReadonlyMap<string, Address>;

export function parseViewers(raw: string | undefined): Viewers {
  const m = new Map<string, Address>();
  if (raw === undefined || raw.trim() === "") return m;
  for (const entry of raw.split(";")) {
    const e = entry.trim();
    if (e === "") continue;
    const i = e.lastIndexOf("=");
    const principal = i > 0 ? e.slice(0, i).trim() : "";
    const vault = i > 0 ? e.slice(i + 1).trim() : "";
    if (!/^https:\/\/[^|\s]+\|\S+$/.test(principal))
      throw new Error("TENANT_VIEWERS: each entry must be <issuer URL>|<sub>=<0xVault>");
    if (!isAddress(vault, { strict: false }) || !/^0x[0-9a-fA-F]{40}$/.test(vault))
      throw new Error("TENANT_VIEWERS: each entry needs a 0x vault address");
    if (m.has(principal)) throw new Error("TENANT_VIEWERS: duplicate principal");
    m.set(principal, getAddress(vault));
  }
  return m;
}

/** The only requests a viewer may make. Everything else is refused before any handler runs. */
export function viewerMayRequest(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return path === "/api/me" || path.startsWith("/ops/");
}
