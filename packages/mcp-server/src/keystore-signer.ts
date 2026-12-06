import { createDecipheriv, pbkdf2Sync, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { AEVUM_CHAIN_ID, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import {
  type Address,
  bytesToHex,
  decodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  type LocalAccount,
  recoverTransactionAddress,
  type TransactionSerializable,
  toFunctionSelector,
  zeroAddress,
} from "viem";
import { privateKeyToAccount, toAccount } from "viem/accounts";
import type { SessionSigner } from "./signer.js";
import {
  type LiveSigningBoundary,
  SigningBoundaryRefusal,
  SigningPolicyViolation,
} from "./signing-boundary.js";

/** What the keystore signer is allowed to sign. Anything else is refused before any key is used. */
export interface SigningPolicy {
  /** The only chain id this signer signs for (EIP-155 chain id is required in every transaction). */
  chainId: number;
  /** The only `to` address: the configured PolicyVault. */
  vault: Address;
  /** Per-payment ceiling enforced by the signer itself, on top of the vault's perTxCap. */
  maxAmountRaw: bigint;
  /** Upper bound on gas × gas price for one payment (wei). Bounds native-fee spend. */
  maxFeeWei: bigint;
  /**
   * Live chains (Aevum 44005) need an explicit opt-in that matches the chain id. Without it the signer
   * loads but refuses to sign: live signing stays disabled by default.
   */
  liveSigningEnabledFor?: number;
}

export { SigningPolicyViolation };

export class KeystoreError extends Error {}

const PAY_SELECTOR = toFunctionSelector(
  "pay(bytes32,bytes32,uint256,uint32,(address,uint8,uint48,uint48,bytes32,uint64,uint64),bytes)",
);

/** Throws unless `tx` is exactly a tier-0 PolicyVault.pay within the policy. Exported for tests. */
export function assertPayTransaction(tx: TransactionSerializable, p: SigningPolicy): void {
  const deny = (rule: string): never => {
    throw new SigningPolicyViolation(rule);
  };
  if (tx.chainId !== p.chainId) deny(`chain id must be ${p.chainId}`);
  // viem may carry these keys as undefined or []: only a non-empty value is a delegation/blob payload.
  const present = (x: unknown) => x !== undefined && x !== null && (!Array.isArray(x) || x.length > 0);
  const t = tx as { authorizationList?: unknown; blobs?: unknown; blobVersionedHashes?: unknown };
  if (
    tx.type === "eip4844" ||
    tx.type === "eip7702" ||
    present(t.authorizationList) ||
    present(t.blobs) ||
    present(t.blobVersionedHashes)
  )
    deny("transaction type not allowed");
  if (!tx.to || !isAddressEqual(tx.to, p.vault)) deny("destination must be the configured PolicyVault");
  if ((tx.value ?? 0n) !== 0n) deny("native value must be 0");
  if (!tx.data || tx.data.slice(0, 10).toLowerCase() !== PAY_SELECTOR)
    deny("only PolicyVault.pay is allowed");
  let args: readonly unknown[];
  try {
    const d = decodeFunctionData({ abi: policyVaultAbi, data: tx.data as Hex });
    if (d.functionName !== "pay") deny("only PolicyVault.pay is allowed");
    args = d.args as readonly unknown[];
  } catch (e) {
    if (e instanceof SigningPolicyViolation) throw e;
    throw new SigningPolicyViolation("calldata does not decode as PolicyVault.pay");
  }
  const amount = args[2] as bigint;
  const att = args[4] as typeof ZERO_ATTESTATION;
  const sig = args[5] as Hex;
  if (amount <= 0n || amount > p.maxAmountRaw) deny(`amount must be 1..${p.maxAmountRaw}`);
  // Risk Attestation is post-MVP: only tier 0 (zero attestation, empty signature) is signed.
  const zeroAtt =
    isAddressEqual(att.session, zeroAddress) &&
    Object.entries(ZERO_ATTESTATION).every(([k, v]) =>
      k === "session" ? true : String((att as Record<string, unknown>)[k]).toLowerCase() === String(v),
    );
  if (!zeroAtt || sig !== "0x") deny("only tier-0 payments (no risk attestation) are allowed");
  const price = tx.gasPrice ?? tx.maxFeePerGas;
  if (tx.gas === undefined || price === undefined) deny("gas and fee must be set");
  if ((tx.gas as bigint) * (price as bigint) > p.maxFeeWei) deny("fee above the signer's limit");
}

interface KeystoreV3 {
  crypto?: KeystoreCrypto;
  Crypto?: KeystoreCrypto;
}
interface KeystoreCrypto {
  cipher: string;
  cipherparams: { iv: string };
  ciphertext: string;
  kdf: string;
  kdfparams: Record<string, unknown>;
  mac: string;
}

const hexBuf = (s: string) => Buffer.from(s.replace(/^0x/, ""), "hex");

/**
 * Decrypts a Web3 Secret Storage (V3) keystore, the format `cast wallet new|import` writes.
 * Error messages never contain the password, the key or the file contents.
 */
function decryptKeystore(json: string, password: string): Hex {
  let c: KeystoreCrypto | undefined;
  try {
    const k = JSON.parse(json) as KeystoreV3;
    c = k.crypto ?? k.Crypto;
  } catch {
    throw new KeystoreError("keystore is not valid JSON");
  }
  if (c?.cipher !== "aes-128-ctr") throw new KeystoreError("unsupported keystore cipher");
  const kp = (c as KeystoreCrypto).kdfparams;
  const salt = hexBuf(String(kp.salt));
  const dklen = Number(kp.dklen ?? 32);
  let derived: Buffer;
  if (c.kdf === "scrypt") {
    const N = Number(kp.n);
    const r = Number(kp.r);
    const p = Number(kp.p);
    if (!(N > 1 && r > 0 && p > 0) || N > 2 ** 20) throw new KeystoreError("unsupported scrypt parameters");
    derived = scryptSync(password, salt, dklen, { N, r, p, maxmem: 256 * N * r * p + 32 * 1024 * 1024 });
  } else if (c.kdf === "pbkdf2") {
    if (kp.prf !== "hmac-sha256") throw new KeystoreError("unsupported pbkdf2 prf");
    derived = pbkdf2Sync(password, salt, Number(kp.c), dklen, "sha256");
  } else throw new KeystoreError("unsupported keystore kdf");
  const ciphertext = hexBuf(c.ciphertext);
  const mac = hexBuf(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])));
  const expected = hexBuf(c.mac);
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) {
    derived.fill(0);
    throw new KeystoreError("keystore decryption failed (wrong password or corrupted file)");
  }
  const d = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), hexBuf(c.cipherparams.iv));
  const plain = Buffer.concat([d.update(ciphertext), d.final()]);
  derived.fill(0);
  if (plain.length !== 32) {
    plain.fill(0);
    throw new KeystoreError("keystore does not hold a 32-byte secp256k1 key");
  }
  const key = bytesToHex(plain);
  plain.fill(0);
  return key;
}

export interface KeystoreSignerOptions {
  keystorePath: string;
  passwordFile: string;
  /** The public session address this runtime is configured for; the keystore must match it. */
  expectedAddress: Address;
  policy: SigningPolicy;
  /** Addresses this signer must never be (the Owner, the funding faucet, …). */
  forbiddenAddresses: Address[];
  /** Directories the keystore and password file must not live in (e.g. the repository). */
  forbiddenDirs?: string[];
  /**
   * H2 live signing boundary. Required for every Aevum (44005) signature: without it a live signature is
   * refused (`boundary_missing`). The boundary re-checks RPC chain, tx chain, pinned vault, vault runtime
   * code and signer identity immediately before each signature.
   */
  liveBoundary?: LiveSigningBoundary;
}

const inside = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p); // a forbidden dir that does not exist can only match lexically
  }
};

function assertPrivateFile(path: string, what: string, forbiddenDirs: string[]) {
  if (!isAbsolute(path)) throw new KeystoreError(`${what} path must be absolute`);
  let st: ReturnType<typeof statSync>;
  let target: string;
  try {
    st = statSync(path);
    // the file actually opened: every symlink (the file itself or any parent directory) resolved
    target = realpathSync(path);
  } catch {
    throw new KeystoreError(`${what} not found`);
  }
  for (const d of forbiddenDirs) {
    // lexical and real containment, against the lexical and the real forbidden directory
    if (inside(resolve(d), resolve(path)) || inside(real(d), target))
      throw new KeystoreError(`${what} must not be inside ${d}`);
  }
  if (!st.isFile()) throw new KeystoreError(`${what} is not a regular file`);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0)
    throw new KeystoreError(`${what} must not be readable by group or others (chmod 600)`);
}

/**
 * Loads one Agent Session Key from an encrypted keystore and returns a SessionSigner whose account can
 * sign only tier-0 `PolicyVault.pay` transactions within `policy`. Message, typed-data and raw-hash
 * signing are refused. The decrypted key stays in this closure; the returned object exposes only the
 * address, and it never appears in an error, a log line or an MCP result.
 *
 * Not for the Owner: the signer refuses to load if the key's address is in `forbiddenAddresses`.
 */
export function keystoreSessionSigner(o: KeystoreSignerOptions): SessionSigner {
  const dirs = o.forbiddenDirs ?? [];
  assertPrivateFile(o.keystorePath, "keystore file", dirs);
  assertPrivateFile(o.passwordFile, "password file", dirs);
  const password = readFileSync(o.passwordFile, "utf8").replace(/\r?\n$/, "");
  if (password.length === 0) throw new KeystoreError("password file is empty");
  const inner = privateKeyToAccount(decryptKeystore(readFileSync(o.keystorePath, "utf8"), password));
  return boundedSessionSigner(inner, "keystore", o);
}

/** What every in-process session signer (keystore or hosted) is bound to; see keystoreSessionSigner. */
export interface BoundedSignerOptions {
  expectedAddress: Address;
  policy: SigningPolicy;
  forbiddenAddresses: Address[];
  liveBoundary?: LiveSigningBoundary;
}

/**
 * Wraps a local account so it can sign only tier-0 `PolicyVault.pay` within `policy`, re-running the H2
 * live boundary before each Aevum signature and checking the recovered signer afterwards. Shared by the
 * keystore signer and the hosted signer, so both enforce exactly the same signing rules.
 */
export function boundedSessionSigner(
  inner: LocalAccount,
  kind: "keystore" | "hosted",
  o: BoundedSignerOptions,
): SessionSigner {
  const address = getAddress(inner.address);
  if (o.forbiddenAddresses.some((f) => isAddressEqual(f, address)))
    throw new KeystoreError("this keystore belongs to a forbidden address (Owner or funding wallet)");
  if (!isAddressEqual(address, o.expectedAddress))
    throw new KeystoreError("keystore address does not match the configured session address");
  const policy = { ...o.policy, vault: getAddress(o.policy.vault) };
  // H2: a configured vault that differs from the pinned deployment record is refused outright
  if (o.liveBoundary && !isAddressEqual(policy.vault, o.liveBoundary.expectation.address))
    throw new SigningBoundaryRefusal("vault_not_pinned", "configured vault is not the pinned PolicyVault");

  const refuse = (what: string) => async (): Promise<never> => {
    throw new SigningPolicyViolation(`${what} is not allowed for a session signer`);
  };
  const account: LocalAccount = toAccount({
    address,
    signMessage: refuse("message signing"),
    signTypedData: refuse("typed-data signing"),
    async signTransaction(tx, opts) {
      assertChainAllowed(tx.chainId ?? -1);
      assertPayTransaction(tx, policy);
      const live = tx.chainId === AEVUM_CHAIN_ID || policy.chainId === AEVUM_CHAIN_ID;
      if (live) {
        if (!o.liveBoundary)
          throw new SigningBoundaryRefusal(
            "boundary_missing",
            "live signing requires the H2 signing boundary",
          );
        // fresh, uncached evidence for THIS signature; throws a typed refusal before the key is used
        await o.liveBoundary.check(tx, getAddress(inner.address));
      }
      const signed = await inner.signTransaction(tx, opts);
      if (live) {
        // the signature itself must come from the bound session address; otherwise discard it
        const recovered = await recoverTransactionAddress({ serializedTransaction: signed as never });
        if (!o.liveBoundary || !isAddressEqual(recovered, o.liveBoundary.expectedSigner))
          throw new SigningBoundaryRefusal(
            "signer_mismatch",
            "recovered signer is not the bound session address",
          );
      }
      return signed;
    },
  });

  function assertChainAllowed(chainId: number) {
    if (chainId !== policy.chainId)
      throw new SigningPolicyViolation(`this signer only signs on chain ${policy.chainId}`);
    if (chainId === AEVUM_CHAIN_ID && policy.liveSigningEnabledFor !== AEVUM_CHAIN_ID)
      throw new SigningPolicyViolation(
        "live signing on chain 44005 is not enabled (set PROOFMETER_ENABLE_LIVE_SIGNING=44005 after Owner approval)",
      );
  }

  const signer: SessionSigner = {
    kind,
    address,
    account,
    assertChainAllowed,
  };
  // Nothing enumerable besides kind/address/account; the account itself carries no key.
  return Object.freeze(signer);
}
