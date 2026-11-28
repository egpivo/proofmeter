import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bindSessionDatabase } from "../src/session-binding.js";

const SESSION = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function tmp() {
  dir = mkdtempSync(join(tmpdir(), "pm-bind-"));
  mkdirSync(join(dir, "j"), { recursive: true });
  return dir;
}

describe("bindSessionDatabase", () => {
  it("live create-once then matching path succeeds", () => {
    const d = tmp();
    const a = join(d, "j", "a.sqlite");
    const bound = bindSessionDatabase(join(d, "reg"), SESSION, a);
    expect(bound).toContain("a.sqlite");
    expect(bindSessionDatabase(join(d, "reg"), SESSION, a)).toBe(bound);
  });

  it("mismatched journal fails closed", () => {
    const d = tmp();
    bindSessionDatabase(join(d, "reg"), SESSION, join(d, "j", "a.sqlite"));
    expect(() => bindSessionDatabase(join(d, "reg"), SESSION, join(d, "j", "b.sqlite"))).toThrow(
      /refusing to start/,
    );
  });

  it("plugin mode reads an existing binding without mkdir or O_CREAT on a read-only registry", () => {
    const d = tmp();
    const journal = join(d, "j", "a.sqlite");
    const canonical = join(realpathSync(dirname(journal)), basename(journal));
    const reg = join(d, "reg");
    mkdirSync(reg, { mode: 0o700 });
    writeFileSync(
      join(reg, `${SESSION.toLowerCase()}.json`),
      `${JSON.stringify({ session: SESSION.toLowerCase(), journal: canonical })}\n`,
      { mode: 0o600 },
    );
    chmodSync(reg, 0o555);
    const again = bindSessionDatabase(reg, SESSION, journal, { createIfMissing: false });
    expect(again).toContain("a.sqlite");
    chmodSync(reg, 0o700);
  });

  it("plugin mode missing binding fails with Owner instruction and does not create the file", () => {
    const d = tmp();
    const reg = join(d, "reg");
    mkdirSync(reg, { mode: 0o700 });
    expect(() =>
      bindSessionDatabase(reg, SESSION, join(d, "j", "a.sqlite"), { createIfMissing: false }),
    ).toThrow(/Owner must create this file/);
    expect(() => readFileSync(join(reg, `${SESSION.toLowerCase()}.json`))).toThrow();
  });
});
