/**
 * Hosted key store for Option B (hosted Claude session signer). Session keys are generated here, sealed
 * with AES-256-GCM under a key-encryption key (KEK) that exists only as a deployment secret, and stored in
 * the tenant registry. The additional authenticated data binds every ciphertext to its chain, vault and
 * session address, so a sealed key copied to another row (another vault or session) does not decrypt.
 *
 * Only Agent Session Keys are ever held here. Owner keys are never generated, received or stored.
 */
import { type Address, getAddress, type Hex, isAddressEqual } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { SealedHostedKey } from "./registry.js";

export class HostedKeyError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hexToBytes = (h: Hex) =>
  Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => Number.parseInt(x, 16)));
const bytesToHex = (u: Uint8Array) =>
  `0x${[...u].map((x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;

export const HOSTED_KEY_AAD_VERSION = "proofmeter/hosted-session-key/v1";
const aad = (chainId: number, vault: Address, session: Address) =>
  new TextEncoder().encode(
    `${HOSTED_KEY_AAD_VERSION}|${chainId}|${getAddress(vault)}|${getAddress(session)}`,
  );

/** Parses `HOSTED_SIGNER_KEK`: base64 of exactly 32 random bytes. */
export function parseKek(raw: string | undefined): Uint8Array {
  if (!raw) throw new HostedKeyError("kek_missing");
  let k: Uint8Array;
  try {
    k = unb64(raw.trim());
  } catch {
    throw new HostedKeyError("kek_invalid");
  }
  if (k.length !== 32) throw new HostedKeyError("kek_invalid");
  return k;
}

type AesKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export class HostedKeyStore {
  private constructor(
    private readonly kek: AesKey,
    readonly kekId: string,
  ) {}

  /** `kekId` names the KEK generation (stored with each ciphertext; a mismatch never decrypts). */
  static async create(kekBytes: Uint8Array, kekId: string): Promise<HostedKeyStore> {
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(kekId)) throw new HostedKeyError("kek_id_invalid");
    const kek = await crypto.subtle.importKey("raw", kekBytes, "AES-GCM", false, ["encrypt", "decrypt"]);
    kekBytes.fill(0);
    return new HostedKeyStore(kek, kekId);
  }

  /** Generates a new session key for `vault` and returns only its sealed form and address. */
  async generate(vault: Address, chainId: number): Promise<SealedHostedKey> {
    const pk = generatePrivateKey();
    const session = privateKeyToAccount(pk).address;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = hexToBytes(pk);
    try {
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad(chainId, vault, session) },
        this.kek,
        plain,
      );
      return {
        sessionAddress: getAddress(session),
        vaultAddress: getAddress(vault),
        chainId,
        kekId: this.kekId,
        iv: b64(iv),
        ciphertext: b64(new Uint8Array(ct)),
      };
    } finally {
      plain.fill(0);
    }
  }

  /**
   * Decrypts a sealed key for exactly (chainId, vault, session). Any other binding, another KEK, a tampered
   * ciphertext or a key whose address is not `session` is refused; the plaintext never leaves the return value.
   */
  async open(
    k: SealedHostedKey,
    expect: { chainId: number; vault: Address; session: Address },
  ): Promise<Hex> {
    if (k.kekId !== this.kekId) throw new HostedKeyError("kek_mismatch");
    if (
      k.chainId !== expect.chainId ||
      !isAddressEqual(k.vaultAddress, expect.vault) ||
      !isAddressEqual(k.sessionAddress, expect.session)
    )
      throw new HostedKeyError("binding_mismatch");
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: unb64(k.iv),
            additionalData: aad(expect.chainId, expect.vault, expect.session),
          },
          this.kek,
          unb64(k.ciphertext),
        ),
      );
    } catch {
      throw new HostedKeyError("decrypt_failed");
    }
    try {
      if (plain.length !== 32) throw new HostedKeyError("decrypt_failed");
      const pk = bytesToHex(plain);
      if (!isAddressEqual(privateKeyToAccount(pk).address, expect.session))
        throw new HostedKeyError("address_mismatch");
      return pk;
    } finally {
      plain.fill(0);
    }
  }
}
