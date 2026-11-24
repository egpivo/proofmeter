import { createCipheriv, pbkdf2Sync, randomBytes, scryptSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, type Hex, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/**
 * TEST ONLY. Writes a fresh, ephemeral key as a V3 keystore (cheap KDF parameters) plus a password
 * file, both mode 600, into `dir` (a temp directory). The key is generated here and never returned.
 */
export function writeEphemeralKeystore(
  dir: string,
  o: { kdf?: "scrypt" | "pbkdf2"; privateKey?: Hex; name?: string } = {},
): { keystorePath: string; passwordFile: string; address: Address } {
  const key = o.privateKey ?? generatePrivateKey();
  const password = randomBytes(18).toString("base64url");
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const kdf = o.kdf ?? "scrypt";
  const derived =
    kdf === "scrypt"
      ? scryptSync(password, salt, 32, { N: 1024, r: 8, p: 1 })
      : pbkdf2Sync(password, salt, 1000, 32, "sha256");
  const c = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([c.update(Buffer.from(key.slice(2), "hex")), c.final()]);
  const mac = keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])).slice(2);
  const kdfparams =
    kdf === "scrypt"
      ? { dklen: 32, n: 1024, r: 8, p: 1, salt: salt.toString("hex") }
      : { dklen: 32, c: 1000, prf: "hmac-sha256", salt: salt.toString("hex") };
  const name = o.name ?? "session";
  const keystorePath = join(dir, `${name}.keystore.json`);
  const passwordFile = join(dir, `${name}.password`);
  writeFileSync(
    keystorePath,
    JSON.stringify({
      version: 3,
      id: randomBytes(16).toString("hex"),
      crypto: {
        cipher: "aes-128-ctr",
        cipherparams: { iv: iv.toString("hex") },
        ciphertext: ciphertext.toString("hex"),
        kdf,
        kdfparams,
        mac,
      },
    }),
    { mode: 0o600 },
  );
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  return { keystorePath, passwordFile, address: privateKeyToAccount(key).address };
}
