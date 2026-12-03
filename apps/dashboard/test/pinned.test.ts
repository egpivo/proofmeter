// D2: the Dashboard never trusts server-supplied chain, token, registry, creation code or vault runtime.
import { describe, expect, it } from "vitest";
import { POLICY_VAULT_CREATION_CODE } from "../../../packages/tenant/src/policy-vault-creation.generated.js";
import {
  assertPinnedVault,
  checkPinnedRuntime,
  PINNED_VAULT,
  PinnedIdentityError,
  pinnedDeployment,
  sha256Hex,
} from "../src/tenant/pinned.js";
import type { Eip1193 } from "../src/tenant/wallet.js";

const good = () => ({
  chainId: 44005,
  creationCode: POLICY_VAULT_CREATION_CODE,
  constructorArgs: { token: PINNED_VAULT.token, registry: PINNED_VAULT.registry },
});
const ATTACKER = "0x9999999999999999999999999999999999999999";

describe("D2 deploy info is checked against the pinned build", () => {
  it("the committed creation code matches the pinned sha256", async () => {
    expect(await sha256Hex(POLICY_VAULT_CREATION_CODE as `0x${string}`)).toBe(
      PINNED_VAULT.creationCodeSha256,
    );
  });
  it("accepts the committed deploy info and deploys with the PINNED token and registry", async () => {
    const p = await pinnedDeployment(good());
    expect(p.token).toBe(PINNED_VAULT.token);
    expect(p.registry).toBe(PINNED_VAULT.registry);
    // lower-case server addresses are fine (compared, never used)
    const lc = good();
    lc.constructorArgs.token = lc.constructorArgs.token.toLowerCase() as never;
    await expect(pinnedDeployment(lc)).resolves.toBeDefined();
  });
  it("refuses another chain, token, registry or creation code", async () => {
    const cases: Array<[string, (d: ReturnType<typeof good>) => unknown]> = [
      ["chain", (d) => ({ ...d, chainId: 31337 })],
      ["chain-string", (d) => ({ ...d, chainId: "44005" })],
      ["token", (d) => ({ ...d, constructorArgs: { ...d.constructorArgs, token: ATTACKER } })],
      ["registry", (d) => ({ ...d, constructorArgs: { ...d.constructorArgs, registry: ATTACKER } })],
      ["no-args", (d) => ({ ...d, constructorArgs: undefined })],
      ["code-tweak", (d) => ({ ...d, creationCode: `${d.creationCode.slice(0, -2)}00` })],
      ["code-appended", (d) => ({ ...d, creationCode: `${d.creationCode}00` })],
      ["code-missing", (d) => ({ ...d, creationCode: undefined })],
      ["code-not-hex", (d) => ({ ...d, creationCode: "0xzz" })],
    ];
    for (const [name, f] of cases)
      await expect(pinnedDeployment(f(good()) as never), name).rejects.toBeInstanceOf(PinnedIdentityError);
  });
});

describe("D2 vault verification through the Owner's wallet RPC", () => {
  const VAULT = "0x1234567890123456789012345678901234567890";
  const OWNER = "0x2C58AfB04FD526618F06006C39EE5923b546C716";
  const wallet = (o: { chain?: string; code?: string }) => {
    const calls: string[] = [];
    const eth: Eip1193 = {
      request: async ({ method }) => {
        calls.push(method);
        if (method === "eth_chainId") return o.chain ?? "0xabe5";
        if (method === "eth_getCode") return o.code ?? "0x";
        throw new Error(`unexpected ${method}`);
      },
    };
    return { eth, calls };
  };
  it("refuses a wallet on another chain before reading the vault", async () => {
    const w = wallet({ chain: "0x7a69" });
    await expect(assertPinnedVault(w.eth, VAULT, OWNER)).rejects.toBeInstanceOf(PinnedIdentityError);
    expect(w.calls).toEqual(["eth_chainId"]);
  });
  it("refuses an address with no code or other code; never sends anything", async () => {
    for (const code of ["0x", `0x${"60".repeat(PINNED_VAULT.runtimeLength)}`, "0x6001"]) {
      const w = wallet({ code });
      await expect(assertPinnedVault(w.eth, VAULT, OWNER)).rejects.toThrow(
        /Vault check failed.*Nothing was sent/,
      );
      expect(w.calls).not.toContain("eth_sendTransaction");
    }
  });
  it("checkPinnedRuntime explains missing and wrong-length code", () => {
    expect(checkPinnedRuntime("0x", VAULT, OWNER)).toMatch(/no contract code/);
    expect(checkPinnedRuntime("0x6001", VAULT, OWNER)).toMatch(/length/);
  });
});
