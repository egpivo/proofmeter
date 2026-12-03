import { existsSync, statSync } from "node:fs";

/**
 * F1: SQLite files of the hosted services hold principals, SIWE proofs, quotes and receipts. They are
 * created under umask 027 (files 0640, directories 0750) and every existing database file and sidecar is
 * checked before it is opened: no access for "other" and no group write. An overly permissive file is
 * REFUSED, never silently chmod-ed, so an operator sees and fixes the exposure deliberately.
 */
export const SERVICE_UMASK = 0o027;
export const SQLITE_SIDECARS = ["", "-journal", "-wal", "-shm"] as const;

export class InsecureFileError extends Error {
  constructor(
    readonly path: string,
    readonly mode: number,
  ) {
    super(
      `${path} has mode ${(mode & 0o777).toString(8).padStart(3, "0")}; ` +
        "no access for others and no group write is allowed (e.g. chmod 640)",
    );
    this.name = "InsecureFileError";
  }
}

/** Sets the process umask to 027 and returns the previous value. Call before any database is created. */
export function applyServiceUmask(): number {
  return process.umask(SERVICE_UMASK);
}

/** True if the mode grants nothing to "other" and no write to the group. */
export function isPrivateMode(mode: number): boolean {
  return (mode & 0o007) === 0 && (mode & 0o020) === 0;
}

/** Checks a database and every existing -journal/-wal/-shm sidecar. Missing files are fine (created later). */
export function assertPrivateDbFiles(dbPath: string): void {
  for (const suffix of SQLITE_SIDECARS) {
    const p = `${dbPath}${suffix}`;
    if (!existsSync(p)) continue;
    const m = statSync(p).mode;
    if (!isPrivateMode(m)) throw new InsecureFileError(p, m);
  }
}
