/**
 * Block-pinned readiness snapshot: every input to paymentReadiness() and the simulated pay() are read at the
 * SAME block, with the same service id, price and version, so the two can be compared without a race (e.g. a
 * velocity accumulator decaying, or another payment landing, between the reads). Read-only: eth_call only.
 */
import { newRequestId, policyVaultAbi, serviceRegistryAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import {
  type Address,
  BaseError,
  CallExecutionError,
  ContractFunctionRevertedError,
  erc20Abi,
  type Hex,
  type PublicClient,
} from "viem";
import { paymentReadiness, type Readiness, type ReadinessInput } from "./payment-readiness.ts";

export type Simulation =
  | { result: "would succeed" }
  | { result: "reverts"; error: string }
  /** Anything that is not a decoded contract revert (RPC failure, undecodable revert): never treated as agreement. */
  | { result: "error"; error: string };

export interface ReadinessSnapshot {
  blockNumber: bigint;
  timestamp: number;
  service: { id: Hex; price: bigint; version: number; active: boolean };
  input: ReadinessInput;
  readiness: Readiness;
  simulation: Simulation;
  /** true only if both say "can pay", or both say "cannot" and the first blocker IS the decoded revert. */
  consistent: boolean;
}

export async function readinessSnapshot(
  client: PublicClient,
  c: { vault: Address; registry: Address; token: Address },
  session: Address,
  serviceId: Hex,
  blockNumber?: bigint,
): Promise<ReadinessSnapshot> {
  const block = await client.getBlock(blockNumber === undefined ? { blockTag: "latest" } : { blockNumber });
  const at = { blockNumber: block.number } as const;
  const v = { address: c.vault, abi: policyVaultAbi, ...at } as const;
  const r = <T>(functionName: string, args: unknown[] = []) =>
    client.readContract({ ...v, functionName, args } as never) as Promise<T>;
  const [svc, s, allowed, ownerCap, ownerSpent, cap, halfLife, acc, vaultBalance] = await Promise.all([
    client.readContract({
      address: c.registry,
      abi: serviceRegistryAbi,
      functionName: "getService",
      args: [serviceId],
      ...at,
    }),
    r<{
      perTxCap: bigint;
      sessionCap: bigint;
      spent: bigint;
      expiry: number;
      generation: bigint;
      revoked: boolean;
    }>("getSession", [session]),
    r<boolean>("isServiceAllowed", [session, serviceId]),
    r<bigint>("ownerCap"),
    r<bigint>("ownerSpent"),
    r<bigint>("baseVelocityCap"),
    r<bigint>("halfLife"),
    r<bigint>("currentAccumulator"),
    client.readContract({
      address: c.token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [c.vault],
      ...at,
    }),
  ]);
  const [provider, , price, version, active] = svc as readonly [Address, Address, bigint, number, boolean];
  const input: ReadinessInput = {
    now: Number(block.timestamp),
    amount: price,
    session: { ...s, expiry: Number(s.expiry) },
    serviceAllowed: allowed,
    serviceActive: active && provider !== "0x0000000000000000000000000000000000000000",
    ownerCap,
    ownerSpent,
    velocity: { halfLifeSec: Number(halfLife), baseVelocityCap: cap, currentAccumulatorUD60x18: acc },
    vaultBalance,
  };
  const readiness = paymentReadiness(input);

  let simulation: Simulation;
  try {
    await client.simulateContract({
      ...v,
      functionName: "pay",
      // same service, registry price and version as the readiness inputs; fresh requestId (check 12)
      args: [serviceId, newRequestId(), price, version, ZERO_ATTESTATION, "0x"],
      account: session,
    });
    simulation = { result: "would succeed" };
  } catch (e) {
    const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
    simulation = name
      ? { result: "reverts", error: name }
      : {
          result: "error",
          error: e instanceof CallExecutionError || e instanceof BaseError ? e.shortMessage : String(e),
        };
  }
  const consistent =
    simulation.result === "would succeed"
      ? readiness.canPayNow
      : simulation.result === "reverts" && !readiness.canPayNow && readiness.blockers[0] === simulation.error;
  return {
    blockNumber: block.number,
    timestamp: Number(block.timestamp),
    service: { id: serviceId, price, version, active },
    input,
    readiness,
    simulation,
    consistent,
  };
}
