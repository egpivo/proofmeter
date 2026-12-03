import { createHash, randomBytes } from "node:crypto";
import { type Address, getAddress } from "viem";

/**
 * EIP-4361 (SIWE) Owner-wallet proof. The server builds the whole message and stores it; the browser only
 * returns a signature. The message binds: domain, URI, chain, a one-time nonce, issue/expiry time and a
 * Request ID derived from the authenticated principal, so a signature can never be replayed for another
 * account, chain, site or after expiry.
 */
export interface SiweConfig {
  /** RFC 3986 authority of the Dashboard, e.g. "proofmeter.egpivo.dev". */
  domain: string;
  /** Origin URI of the Dashboard, e.g. "https://proofmeter.egpivo.dev". */
  uri: string;
  chainId: number;
  /** Challenge lifetime in seconds (default 300). */
  ttlSec?: number;
}

export const SIWE_STATEMENT =
  "ProofMeter: I control this wallet and register it as the Owner of my ProofMeter account. This signature does not authorize any transaction or payment.";

/** Stable, non-reversible binding of the challenge to the authenticated principal (iss|sub). */
export const principalBinding = (principal: string) =>
  `pm-principal-${createHash("sha256").update(principal, "utf8").digest("hex").slice(0, 32)}`;

export const newNonce = () => randomBytes(16).toString("hex"); // 128-bit, alphanumeric (EIP-4361: >= 8 chars)

export interface SiweFields {
  domain: string;
  address: Address;
  statement: string;
  uri: string;
  version: "1";
  chainId: number;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
  requestId: string;
}

export function buildSiweMessage(f: SiweFields): string {
  return [
    `${f.domain} wants you to sign in with your Ethereum account:`,
    getAddress(f.address),
    "",
    f.statement,
    "",
    `URI: ${f.uri}`,
    `Version: ${f.version}`,
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Expiration Time: ${f.expirationTime}`,
    `Request ID: ${f.requestId}`,
  ].join("\n");
}

/** Strict parser for messages produced by buildSiweMessage (used to re-check a stored challenge). */
export function parseSiweMessage(m: string): SiweFields {
  const lines = m.split("\n");
  const head = /^(.+) wants you to sign in with your Ethereum account:$/.exec(lines[0] ?? "");
  const field = (i: number, name: string) => {
    const l = lines[i] ?? "";
    if (!l.startsWith(`${name}: `)) throw new Error(`SIWE: expected ${name}`);
    return l.slice(name.length + 2);
  };
  if (!head || lines.length !== 12 || lines[2] !== "" || lines[4] !== "")
    throw new Error("SIWE: malformed message");
  const version = field(6, "Version");
  if (version !== "1") throw new Error("SIWE: unsupported version");
  return {
    domain: head[1] as string,
    address: getAddress(lines[1] as string),
    statement: lines[3] as string,
    uri: field(5, "URI"),
    version: "1",
    chainId: Number(field(7, "Chain ID")),
    nonce: field(8, "Nonce"),
    issuedAt: field(9, "Issued At"),
    expirationTime: field(10, "Expiration Time"),
    requestId: field(11, "Request ID"),
  };
}
