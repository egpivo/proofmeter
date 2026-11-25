/**
 * H2: expected deployed runtime of the Aevum PolicyVault, recomputed from the local Foundry build.
 * OFFLINE: reads contracts/out and deployments/; makes no network call.
 *
 *   node --experimental-strip-types scripts/runtime-expectation.ts             # print the expectation
 *   node --experimental-strip-types scripts/runtime-expectation.ts --check     # exit 1 unless it equals the committed file
 *   node --experimental-strip-types scripts/runtime-expectation.ts --write     # rewrite the committed file (review the diff!)
 *   node --experimental-strip-types scripts/runtime-expectation.ts --verify-code <file>
 *        <file> holds the hex `result` of eth_getCode(vault, "latest") (or the whole JSON-RPC response);
 *        verified against the COMMITTED expectation only. Exit 0 = match.
 *
 * Method: take deployedBytecode.object from contracts/out/PolicyVault.sol/PolicyVault.json, zero every
 * byte range listed in deployedBytecode.immutableReferences, keccak256 the result ("masked runtime").
 * The CBOR metadata tail (bytecodeHash: ipfs) is NOT masked: it commits to the exact sources and compiler
 * settings, and the deployment record says the runtime was matched against this build. Each immutable
 * range must additionally hold the value derived from deployments/aevum-testnet.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeAbiParameters,
  getAddress,
  type Hex,
  hexToBytes,
  keccak256,
  numberToHex,
  pad,
  stringToHex,
  toHex,
} from "viem";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const ARTIFACT = resolve(ROOT, "contracts/out/PolicyVault.sol/PolicyVault.json");
export const RECORD = resolve(ROOT, "deployments/aevum-testnet.json");
export const EXPECTATION_FILE = resolve(ROOT, "deployments/aevum-testnet.runtime.json");

/**
 * PolicyVault's immutables, keyed by the first byte offset of their first reference. AST ids are not
 * stable across `forge build` invocations, but offsets are fixed by the (hash-pinned) runtime. The set
 * of reference ranges must match this table exactly. The Anvil test deploys this build and checks that
 * every range holds the value named here (owner/token/registry/EIP-712 fields).
 */
const IMMUTABLE_BY_OFFSET: Record<number, string> = {
  8228: "EIP712._cachedDomainSeparator",
  8186: "EIP712._cachedChainId",
  8144: "EIP712._cachedThis",
  8309: "EIP712._hashedName",
  8349: "EIP712._hashedVersion",
  7987: "EIP712._name",
  8031: "EIP712._version",
  1143: "PolicyVault.owner",
  1577: "PolicyVault.token",
  743: "PolicyVault.registry",
};

interface Range {
  start: number;
  length: number;
}
export interface RuntimeExpectationFile {
  description: string;
  network: string;
  chainId: number;
  contract: "PolicyVault";
  address: string;
  compiler: Record<string, unknown>;
  runtimeLength: number;
  metadata: { policy: string; cborLength: number; cborHex: string };
  maskedRuntimeKeccak: Hex;
  fullRuntimeKeccak: Hex;
  immutables: { name: string; ranges: Range[]; value: Hex }[];
  procedure: string[];
}

const short = (s: string): Hex => {
  const b = hexToBytes(stringToHex(s));
  if (b.length > 31) throw new Error("long EIP-712 strings are not immutables");
  const o = new Uint8Array(32);
  o.set(b);
  o[31] = b.length;
  return toHex(o);
};

export function computeExpectation(): RuntimeExpectationFile {
  const art = JSON.parse(readFileSync(ARTIFACT, "utf8"));
  const rec = JSON.parse(readFileSync(RECORD, "utf8"));
  const pv = rec.contracts.PolicyVault;

  // the local build must use the compiler settings recorded for the deployment
  const meta = JSON.parse(art.rawMetadata);
  const s = meta.settings;
  const c = rec.compiler;
  const got = {
    solc: meta.compiler.version.split("+")[0],
    optimizer: s.optimizer.enabled,
    optimizerRuns: s.optimizer.runs,
    evmVersion: s.evmVersion,
    viaIR: s.viaIR ?? false,
    bytecodeHash: s.metadata?.bytecodeHash ?? "ipfs",
  };
  for (const [k, v] of Object.entries(got))
    if (c[k] !== v) throw new Error(`local build ${k}=${v} differs from the deployment record (${c[k]})`);

  const code = art.deployedBytecode.object as Hex;
  const refs = art.deployedBytecode.immutableReferences as Record<string, Range[]>;
  const groups = Object.values(refs)
    .map((rs) => [...rs].sort((a, b) => a.start - b.start))
    .sort((a, b) => (a[0] as Range).start - (b[0] as Range).start);
  const firsts = groups.map((g) => (g[0] as Range).start);
  const known = Object.keys(IMMUTABLE_BY_OFFSET).map(Number);
  if (firsts.length !== known.length || firsts.some((f) => !known.includes(f)))
    throw new Error(`immutable layout changed: ${firsts.join()} (review and update IMMUTABLE_BY_OFFSET)`);

  const name = pv.eip712Domain.name as string;
  const version = pv.eip712Domain.version as string;
  const hashedName = keccak256(stringToHex(name));
  const hashedVersion = keccak256(stringToHex(version));
  const word = (a: string) => pad(getAddress(a).toLowerCase() as Hex, { size: 32 });
  const values: Record<string, Hex> = {
    "EIP712._cachedDomainSeparator": keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
        ],
        [
          keccak256(
            stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
          ),
          hashedName,
          hashedVersion,
          BigInt(rec.chainId),
          getAddress(pv.address),
        ],
      ),
    ),
    "EIP712._cachedChainId": numberToHex(rec.chainId, { size: 32 }),
    "EIP712._cachedThis": word(pv.address),
    "EIP712._hashedName": hashedName,
    "EIP712._hashedVersion": hashedVersion,
    "EIP712._name": short(name),
    "EIP712._version": short(version),
    // owner = msg.sender of the constructor = deployer
    "PolicyVault.owner": word(pv.owner),
    "PolicyVault.token": word(pv.constructorArgs[0]),
    "PolicyVault.registry": word(pv.constructorArgs[1]),
  };
  if (getAddress(pv.owner) !== getAddress(rec.deployer)) throw new Error("record owner != deployer");

  const bytes = hexToBytes(code);
  const masked = bytes.slice();
  const full = bytes.slice();
  const immutables = groups.map((ranges) => {
    const n = IMMUTABLE_BY_OFFSET[(ranges[0] as Range).start] as string;
    const v = hexToBytes(values[n] as Hex);
    for (const r of ranges) {
      if (r.length !== 32) throw new Error("unexpected immutable width");
      masked.fill(0, r.start, r.start + r.length);
      full.set(v, r.start);
    }
    return { name: n, ranges, value: values[n] as Hex };
  });
  const cborLength = (bytes[bytes.length - 2] as number) * 256 + (bytes[bytes.length - 1] as number);
  return {
    description:
      "Expected deployed runtime of the Aevum PolicyVault (H2 signing boundary). Recompute with tests/integration/scripts/runtime-expectation.ts --check.",
    network: rec.network,
    chainId: rec.chainId,
    contract: "PolicyVault",
    address: getAddress(pv.address),
    compiler: c,
    runtimeLength: bytes.length,
    metadata: {
      policy: "compared exactly (not masked): the ipfs metadata hash pins the exact sources and settings",
      cborLength,
      cborHex: toHex(bytes.slice(bytes.length - 2 - cborLength)),
    },
    maskedRuntimeKeccak: keccak256(masked),
    fullRuntimeKeccak: keccak256(full),
    immutables,
    procedure: [
      "code = eth_getCode(address, 'latest') result, as bytes",
      "require len(code) == runtimeLength",
      "zero every immutables[*].ranges[*] byte range in a copy of code; require keccak256(copy) == maskedRuntimeKeccak",
      "for every immutable range require code[start:start+length] == value",
      "equivalently: require keccak256(code) == fullRuntimeKeccak",
    ],
  };
}

export function verifyCode(codeHex: Hex, e: RuntimeExpectationFile): string[] {
  const b = hexToBytes(codeHex);
  const problems: string[] = [];
  if (b.length !== e.runtimeLength) problems.push(`length ${b.length} != ${e.runtimeLength}`);
  const m = b.slice();
  for (const i of e.immutables) for (const r of i.ranges) m.fill(0, r.start, r.start + r.length);
  if (keccak256(m) !== e.maskedRuntimeKeccak)
    problems.push(`masked keccak ${keccak256(m)} != ${e.maskedRuntimeKeccak}`);
  for (const i of e.immutables)
    for (const r of i.ranges) {
      const got = toHex(b.slice(r.start, r.start + r.length));
      if (got !== i.value) problems.push(`${i.name}@${r.start} = ${got}, expected ${i.value}`);
    }
  if (keccak256(b) !== e.fullRuntimeKeccak)
    problems.push(`full keccak ${keccak256(b)} != ${e.fullRuntimeKeccak}`);
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const text = (x: unknown) => `${JSON.stringify(x, null, 2)}\n`;
  if (args[0] === "--verify-code") {
    const raw = readFileSync(args[1] as string, "utf8").trim();
    const hex = (raw.startsWith("{") ? JSON.parse(raw).result : raw) as Hex;
    const committed = JSON.parse(readFileSync(EXPECTATION_FILE, "utf8")) as RuntimeExpectationFile;
    const p = verifyCode(hex, committed);
    console.log(p.length === 0 ? `MATCH ${committed.address} ${committed.fullRuntimeKeccak}` : p.join("\n"));
    process.exit(p.length === 0 ? 0 : 1);
  }
  const e = computeExpectation();
  if (args[0] === "--write") writeFileSync(EXPECTATION_FILE, text(e));
  else if (args[0] === "--check") {
    const same = readFileSync(EXPECTATION_FILE, "utf8") === text(e);
    console.log(same ? "expectation matches the local build" : "MISMATCH with the committed expectation");
    process.exit(same ? 0 : 1);
  } else process.stdout.write(text(e));
}
