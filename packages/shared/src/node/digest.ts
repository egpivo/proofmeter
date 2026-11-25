import { createHash } from "node:crypto";
import { canonicalManifest } from "../compat/impact.js";

/** SHA-256, lowercase hex, of a UTF-8 string: the digest Impact reports and execution records use. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** SHA-256 of the canonical JSON of a manifest (see `canonicalManifest`). */
export function manifestDigest(manifest: unknown): string {
  return sha256Hex(canonicalManifest(manifest));
}
