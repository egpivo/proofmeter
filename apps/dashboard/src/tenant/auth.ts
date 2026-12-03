/**
 * Auth0 client initialization, shared by every mount of the tenant app.
 *
 * The OAuth redirect callback (`?code=…&state=…`) is a one-time transaction: the SDK deletes the stored
 * transaction as soon as it reads it. React StrictMode runs effects twice in development, so creating a
 * client and handling the callback inside an effect would process the same callback twice, and the second
 * attempt fails with "Invalid state". One initialization promise per Auth0 configuration guarantees that
 * `createAuth0Client` and `handleRedirectCallback` each run once. State validation stays entirely in the SDK.
 */
import { type Auth0Client, createAuth0Client } from "@auth0/auth0-spa-js";

export interface AuthConfig {
  domain: string;
  clientId: string;
  audience: string;
}

/** Only the parameters of the authorization response (iss: RFC 9207 issuer); everything else in the URL is kept. */
const CALLBACK_PARAMS = ["code", "state", "iss"] as const;

export function isCallbackUrl(search: string): boolean {
  const q = new URLSearchParams(search);
  return q.has("code") && q.has("state");
}

/** The current URL without the OAuth callback parameters (code, state, iss); other query parameters and the hash are kept. */
export function withoutCallbackParams(href: string): string {
  const u = new URL(href);
  for (const p of CALLBACK_PARAMS) u.searchParams.delete(p);
  return `${u.pathname}${u.search}${u.hash}`;
}

let shared: { key: string; promise: Promise<Auth0Client> } | undefined;

const redirectUri = () => `${window.location.origin}${window.location.pathname}`;
const keyOf = (c: AuthConfig) => JSON.stringify([c.domain, c.clientId, c.audience, redirectUri()]);

/**
 * The Auth0 client for this configuration, created once. If the page is an OAuth callback it is handled
 * exactly once, and the callback parameters are removed from the URL whether it succeeds or fails.
 * A failed initialization is forgotten, so the next call starts fresh (e.g. to sign in again).
 */
export function initAuth(config: AuthConfig): Promise<Auth0Client> {
  const key = keyOf(config);
  if (shared?.key === key) return shared.promise;
  const promise = (async () => {
    const c = await createAuth0Client({
      domain: config.domain,
      clientId: config.clientId,
      cacheLocation: "memory",
      authorizationParams: { audience: config.audience, redirect_uri: redirectUri() },
    });
    if (isCallbackUrl(window.location.search)) {
      try {
        await c.handleRedirectCallback();
      } finally {
        window.history.replaceState(
          window.history.state,
          document.title,
          withoutCallbackParams(window.location.href),
        );
      }
    }
    return c;
  })();
  shared = { key, promise };
  promise.catch(() => {
    if (shared?.promise === promise) shared = undefined;
  });
  return promise;
}

/** Test hook: forget the shared client. */
export function resetAuthForTests(): void {
  shared = undefined;
}
