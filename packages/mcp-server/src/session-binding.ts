import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type BindSessionOptions = {
  /** Live MCP creates the first binding with O_EXCL. Ordinary plugins must not. */
  createIfMissing?: boolean;
};

/**
 * Cross-process payment serialization works only if every MCP process of one session key uses the SAME
 * journal database (the session lease lives there). Two processes with different MCP_DB files could
 * otherwise each see "no unresolved payment" and pay independently.
 *
 * This binds a session address to one canonical journal path in a per-user registry directory, created
 * with O_EXCL when allowed. A process whose MCP_DB differs from the bound path refuses to start (fail closed).
 * Re-binding is an operator action: delete the binding file.
 */
export function bindSessionDatabase(
  registryDir: string,
  session: string,
  dbPath: string,
  opts: BindSessionOptions = {},
): string {
  const createIfMissing = opts.createIfMissing !== false;
  const canonical = canonicalJournalPath(dbPath);
  const file = join(registryDir, `${session.toLowerCase()}.json`);

  const existing = readExistingBinding(file);
  if (existing.kind === "ok") {
    if (existing.journal !== canonical)
      throw mismatchError(session, existing.journal, canonical, file);
    return canonical;
  }
  if (existing.kind === "unreadable") {
    throw new Error(
      `session ${session} is bound to journal (unreadable binding); refusing to start with ${canonical}. ` +
        `All MCP processes of one session must share one MCP_DB (binding: ${file}).`,
    );
  }

  if (!createIfMissing) {
    throw new Error(
      `proofmeter plugin: no session binding for ${session} at ${file}. ` +
        `Owner must create this file (public session address and journal path only) before starting the plugin. ` +
        `The plugin will not mkdir the registry or create bindings.`,
    );
  }

  mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, `${JSON.stringify({ session: session.toLowerCase(), journal: canonical })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return canonical;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const raced = readExistingBinding(file);
  if (raced.kind === "ok" && raced.journal === canonical) return canonical;
  throw mismatchError(
    session,
    raced.kind === "ok" ? raced.journal : "(unreadable binding)",
    canonical,
    file,
  );
}

function canonicalJournalPath(dbPath: string): string {
  const abs = resolve(dbPath);
  return join(realpathSync(dirname(abs)), basename(abs));
}

function readExistingBinding(file: string): { kind: "missing" } | { kind: "ok"; journal: string } | { kind: "unreadable" } {
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw e;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`proofmeter: session binding must not be a symlink (${file})`);
  }
  try {
    const journal = (JSON.parse(readFileSync(file, "utf8")) as { journal?: string }).journal;
    if (typeof journal !== "string" || journal.length === 0) return { kind: "unreadable" };
    return { kind: "ok", journal };
  } catch {
    return { kind: "unreadable" };
  }
}

function mismatchError(session: string, bound: string, canonical: string, file: string): Error {
  return new Error(
    `session ${session} is bound to journal ${bound}; refusing to start with ${canonical}. ` +
      `All MCP processes of one session must share one MCP_DB (binding: ${file}).`,
  );
}
