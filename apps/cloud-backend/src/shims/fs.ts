/**
 * node:fs for the cloud backend. SQLite database "files" are virtual (kept by the sqlite shim), so their
 * existence, removal and permissions come from there; F1 POSIX modes are replaced by Cloudflare account access
 * control. Every other path:
 *  - "workers" mode (set by the Worker entry): directories exist, nothing else is available;
 *  - "node" mode (default; the acceptance tests): delegated to the real node:fs.
 */
import { dropVirtualFile, virtualFileExists } from "./sqlite.js";

// biome-ignore lint/suspicious/noExplicitAny: thin pass-through to the real node:fs (Node mode only)
type RealFs = Record<string, any>;
let mode: "node" | "workers" = "node";
export function setFsMode(m: "node" | "workers"): void {
  mode = m;
}
const real = (): RealFs =>
  (process as unknown as { getBuiltinModule(m: string): RealFs }).getBuiltinModule("node:fs");

const SIDECAR = /\.sqlite-(wal|shm|journal)$/;
const DB = /\.sqlite$/;
const isDbPath = (p: unknown) => typeof p === "string" && (DB.test(p) || SIDECAR.test(p));

export function existsSync(p: string): boolean {
  if (isDbPath(p)) return DB.test(p) && virtualFileExists(p);
  return mode === "workers" ? true : real().existsSync(p);
}
export function mkdirSync(p: string, o?: unknown): string | undefined {
  return mode === "workers" ? undefined : real().mkdirSync(p, o);
}
export function chmodSync(p: string, m: number): void {
  if (isDbPath(p) || mode === "workers") return;
  real().chmodSync(p, m);
}
export function rmSync(p: string, o?: unknown): void {
  if (isDbPath(p)) {
    if (DB.test(p)) dropVirtualFile(p);
    return;
  }
  if (mode === "node") real().rmSync(p, o);
}
export function statSync(p: string, o?: unknown) {
  if (isDbPath(p)) {
    if (!existsSync(p))
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), { code: "ENOENT" });
    return { mode: 0o100640, isFile: () => true, isDirectory: () => false, size: 0 };
  }
  if (mode === "workers") return { mode: 0o040750, isFile: () => false, isDirectory: () => true, size: 0 };
  return real().statSync(p, o);
}
export function realpathSync(p: string): string {
  if (isDbPath(p) || mode === "workers") return p;
  try {
    return real().realpathSync(p);
  } catch {
    return p;
  }
}
const passthrough =
  (name: string) =>
  (...a: unknown[]) => {
    if (mode === "workers") throw new Error(`fs shim: ${name} is not available in the cloud backend`);
    return real()[name]?.(...a);
  };
export const readFileSync = passthrough("readFileSync");
export const writeFileSync = passthrough("writeFileSync");
export const mkdtempSync = passthrough("mkdtempSync");
export const readdirSync = passthrough("readdirSync");
export const copyFileSync = passthrough("copyFileSync");
export const unlinkSync = passthrough("unlinkSync");
export const openSync = passthrough("openSync");
export const closeSync = passthrough("closeSync");
export const lstatSync = passthrough("lstatSync");
export const promises = new Proxy({}, { get: (_t, k) => real().promises?.[k as string] });
export default {
  existsSync,
  mkdirSync,
  chmodSync,
  rmSync,
  statSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  readdirSync,
  copyFileSync,
  unlinkSync,
  openSync,
  closeSync,
  lstatSync,
  promises,
};
