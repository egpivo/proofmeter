import { policyVaultAbi } from "@proofmeter/shared";
import { type Address, encodeDeployData, encodeFunctionData, erc20Abi, type Hex, zeroAddress } from "viem";

/**
 * Every transaction the reviewer's OWN wallet is asked to send during onboarding, with a human description
 * shown (and confirmed) before the wallet prompt. The server never signs or sends any of these.
 */
export interface PlannedTx {
  id: string;
  title: string;
  /** Undefined for the contract creation. */
  to?: Address;
  data: Hex;
  details: Array<[string, string]>;
}

export const fmt6 = (raw: bigint) => {
  const s = raw.toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)} tUSD8`;
};

export function deployVaultTx(creationCode: Hex, token: Address, registry: Address): PlannedTx {
  return {
    id: "deploy",
    title: "Deploy your PolicyVault",
    data: encodeDeployData({ abi: policyVaultAbi, bytecode: creationCode, args: [token, registry] }),
    details: [
      ["Contract", "PolicyVault (the committed ProofMeter build)"],
      ["Owner", "the connected wallet (msg.sender)"],
      ["Token (tUSD8)", token],
      ["ServiceRegistry", registry],
    ],
  };
}

export interface PolicyPlan {
  token: Address;
  vault: Address;
  /** The proven Owner wallet: the session must never be this address. */
  owner: Address;
  session: Address;
  serviceId: Hex;
  depositRaw: bigint;
  ownerCapRaw: bigint;
  velocityCapRaw: bigint;
  halfLifeSec: bigint;
  perTxRaw: bigint;
  sessionCapRaw: bigint;
  /** Unix seconds. */
  expiry: number;
}

/** approve -> deposit -> setOwnerCap -> setVelocity -> createSession (all to the reviewer's own vault). */
export function policyTxs(p: PolicyPlan): PlannedTx[] {
  const s = p.session.toLowerCase();
  if (s === zeroAddress) throw new Error("session must not be the zero address");
  if (s === p.vault.toLowerCase()) throw new Error("session must differ from the vault");
  if (s === p.owner.toLowerCase()) throw new Error("session must not be your Owner wallet");
  if (p.perTxRaw <= 0n || p.sessionCapRaw < p.perTxRaw)
    throw new Error("session cap must be at least the per-payment limit");
  if (p.ownerCapRaw < p.sessionCapRaw) throw new Error("Owner cap must be at least the session cap");
  return [
    {
      id: "approve",
      title: "Allow your vault to take the deposit",
      to: p.token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [p.vault, p.depositRaw] }),
      details: [
        ["Call", "tUSD8.approve"],
        ["Spender", p.vault],
        ["Amount", fmt6(p.depositRaw)],
      ],
    },
    {
      id: "deposit",
      title: "Deposit into your vault",
      to: p.vault,
      data: encodeFunctionData({ abi: policyVaultAbi, functionName: "deposit", args: [p.depositRaw] }),
      details: [
        ["Call", "PolicyVault.deposit"],
        ["Amount", fmt6(p.depositRaw)],
      ],
    },
    {
      id: "ownerCap",
      title: "Set your total spending cap",
      to: p.vault,
      data: encodeFunctionData({ abi: policyVaultAbi, functionName: "setOwnerCap", args: [p.ownerCapRaw] }),
      details: [
        ["Call", "PolicyVault.setOwnerCap"],
        ["Owner cap", fmt6(p.ownerCapRaw)],
      ],
    },
    {
      id: "velocity",
      title: "Set the spending-rate limit",
      to: p.vault,
      data: encodeFunctionData({
        abi: policyVaultAbi,
        functionName: "setVelocity",
        args: [p.velocityCapRaw, p.halfLifeSec],
      }),
      details: [
        ["Call", "PolicyVault.setVelocity"],
        ["Velocity cap", fmt6(p.velocityCapRaw)],
        ["Half-life", `${p.halfLifeSec} s`],
      ],
    },
    {
      id: createSessionStepId(p.session),
      title: "Create the Codex payment session",
      to: p.vault,
      data: encodeFunctionData({
        abi: policyVaultAbi,
        functionName: "createSession",
        args: [p.session, p.perTxRaw, p.sessionCapRaw, p.expiry, [p.serviceId]],
      }),
      details: [
        ["Call", "PolicyVault.createSession"],
        ["Session (Codex, public address)", p.session],
        ["Per-payment limit", fmt6(p.perTxRaw)],
        ["Session cap", fmt6(p.sessionCapRaw)],
        ["Expires", new Date(p.expiry * 1000).toISOString()],
        ["Allowed service", p.serviceId],
      ],
    },
  ];
}

/**
 * Progress id of the createSession step. It names the session address, so a confirmed createSession for an
 * earlier (since revoked) session is never mistaken for the new session's transaction.
 */
export function createSessionStepId(session: Address): string {
  return `createSession:${session.toLowerCase()}`;
}

export function revokeSessionTx(vault: Address, session: Address): PlannedTx {
  return {
    id: "revoke",
    title: "Revoke the Codex session",
    to: vault,
    data: encodeFunctionData({ abi: policyVaultAbi, functionName: "revokeSession", args: [session] }),
    details: [
      ["Call", "PolicyVault.revokeSession"],
      ["Session", session],
      ["Effect", "the session can no longer pay; this cannot be undone"],
    ],
  };
}
