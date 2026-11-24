import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Cross-process payment serialization works only if every MCP process of one session key uses the SAME
 * journal database (the session lease lives there). Two processes with different MCP_DB files could
 * otherwise each see "no unresolved payment" and pay independently.
 *
 * This binds a session address to one canonical journal path in a per-user registry directory, created
 * with O_EXCL. A process whose MCP_DB differs from the bound path refuses to start (fail closed). It
 * protects processes of the same OS user on one host; it cannot coordinate across hosts or users.
 * Re-binding (e.g. after deliberately moving the journal) is an operator action: delete the binding file.
 */
export function bindSessionDatabase(registryDir: string, session: string, dbPath: string): string {
  mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  const abs = resolve(dbPath);
  const canonical = join(realpathSync(dirname(abs)), basename(abs));
  const file = join(registryDir, `${session.toLowerCase()}.json`);
  try {
    writeFileSync(file, `${JSON.stringify({ session: session.toLowerCase(), journal: canonical })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return canonical;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  let bound: string | undefined;
  try {
    bound = (JSON.parse(readFileSync(file, "utf8")) as { journal?: string }).journal;
  } catch {
    bound = undefined;
  }
  if (bound !== canonical)
    throw new Error(
      `session ${session} is bound to journal ${bound ?? "(unreadable binding)"}; refusing to start with ${canonical}. ` +
        `All MCP processes of one session must share one MCP_DB (binding: ${file}).`,
    );
  return canonical;
}
