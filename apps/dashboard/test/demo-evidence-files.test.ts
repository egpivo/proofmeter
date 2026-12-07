/**
 * The committed public demo evidence (apps/dashboard/public/demo/), served by Netlify to the anonymous ?view=demo
 * page. Guards: every tab's file exists, parses under the provenance rules, matches its tab's tier, carries the
 * verified Aevum transactions unchanged, and contains nothing private.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDemoEvidence } from "@proofmeter/shared/demo-evidence";
import { describe, expect, it } from "vitest";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "demo");
const raw = (f: string) => readFileSync(join(dir, f), "utf8");

// Same file → tier mapping as the TABS of src/demo/DemoView.tsx
const TABS = [
  { file: "aevum-replay.json", tier: "LIVE_AEVUM_RECORDED" },
  { file: "local-anvil.json", tier: "LOCAL_ANVIL" },
  { file: "aevum-fork.json", tier: "AEVUM_FORK" },
] as const;

describe("committed demo evidence", () => {
  it.each(TABS)("$file parses and matches its tab tier", ({ file, tier }) => {
    const f = parseDemoEvidence(JSON.parse(raw(file)));
    expect(f.section.tier).toBe(tier);
    expect(f.section.sequence.length).toBeGreaterThan(0);
  });

  it("the live Aevum replay keeps the verified transactions (chain 44005)", () => {
    const s = parseDemoEvidence(JSON.parse(raw("aevum-replay.json"))).section;
    const receipts = s.sessions.map((c) => [c.key, c.receipt?.txHash, c.receipt?.blockNumber]);
    expect(receipts).toEqual([
      ["claude", "0xa65ada298360683ba1785385480208db4d5a3cc770d220aebf7d63c32206b243", "4585855"],
      ["codex", "0x1be77df6b4f287d830f1ce7f92e6e6cd4b97c3f4a327448d3dd734060a7ac499", "4586412"],
    ]);
    expect(raw("aevum-replay.json")).toContain("QDay Aevum Testnet (44005)");
  });

  it.each(TABS)("$file contains no private data", ({ file }) => {
    const text = raw(file);
    // every 32-byte hex value is a labelled transaction hash, never a key
    const hex32 = [...text.matchAll(/0x[0-9a-fA-F]{64}/g)].map((m) => m[0]);
    const txHashes = new Set(
      [...text.matchAll(/"txHash":\s*"(0x[0-9a-fA-F]{64})"/g)].map((m) => (m[1] as string).toLowerCase()),
    );
    for (const h of hex32) expect(txHashes.has(h.toLowerCase())).toBe(true);
    // no credential fields or formats (prose such as "without private keys" is allowed)
    expect(text).not.toMatch(/"[A-Za-z_]*(private_?key|mnemonic|secret|token|password)[A-Za-z_]*"\s*:/i);
    expect(text).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/);
    expect(text).not.toMatch(/\/Users\/|\/home\/|[A-Z]:\\\\|~\//);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
});
