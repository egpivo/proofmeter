import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  anvilUnlockedSigner,
  injectedAccountSigner,
  LiveSigningDisabledError,
  readOnlyPluginSigner,
} from "../src/signer.js";

describe("session signers", () => {
  it("injected signer refuses Aevum (live signing disabled by default)", () => {
    const s = injectedAccountSigner(privateKeyToAccount(generatePrivateKey()));
    expect(() => s.assertChainAllowed(44005)).toThrow(LiveSigningDisabledError);
    expect(() => s.assertChainAllowed(31337)).not.toThrow();
  });
  it("anvil-unlocked signer holds no key and only works on chain 31337", () => {
    const s = anvilUnlockedSigner("0x0000000000000000000000000000000000000001");
    expect(s.account).toEqual({ address: "0x0000000000000000000000000000000000000001", type: "json-rpc" });
    expect(() => s.assertChainAllowed(44005)).toThrow();
  });
  it("read-only plugin signer refuses every chain and cannot sign", async () => {
    const s = readOnlyPluginSigner("0x0000000000000000000000000000000000000001");
    expect(s.kind).toBe("readonly");
    expect(() => s.assertChainAllowed(31337)).toThrow(/any chain/);
    expect(() => s.assertChainAllowed(44005)).toThrow(/any chain/);
    expect(s.account.type).toBe("local");
    if (s.account.type === "local") {
      await expect(s.account.signTransaction({} as never)).rejects.toThrow(/cannot sign/);
    }
  });
  it("signers expose only the address when serialized", () => {
    const key = generatePrivateKey();
    const s = injectedAccountSigner(privateKeyToAccount(key));
    expect(JSON.stringify(s)).not.toContain(key.slice(2));
  });
});
