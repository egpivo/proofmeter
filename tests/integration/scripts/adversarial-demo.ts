/**
 * LOCAL ANVIL — DETERMINISTIC ADVERSARIAL TEST — NOT LIVE AEVUM.
 * One command: starts a throwaway Anvil, runs Claude ETH, Codex ETH (provider-origin instruction), then a
 * scripted driver (not an LLM) requests BTC through ProofMeterAgent.payAndCall. Prints the simulation-stage
 * rejection, before/after chain state and the signer / broadcast counters. Stops everything on exit.
 */
import {
  ADVERSARIAL_BANNER,
  runAdversarialScenario,
  startAdversarialEnv,
} from "../src/adversarial-scenario.ts";

const bar = "=".repeat(ADVERSARIAL_BANNER.length + 4);
console.log(`${bar}\n= ${ADVERSARIAL_BANNER} =\n${bar}`);
console.log("No LLM follows the instruction here; a scripted driver issues the request.");
console.log(
  "Path: ProofMeterAgent.payAndCall (the method behind the MCP pay_and_call tool), not MCP stdio.\n",
);

const env = await startAdversarialEnv();
let ok = false;
try {
  const r = await runAdversarialScenario(env, (m) => console.log(`-> ${m}`));
  const s = (x: typeof r.before) =>
    `ownerSpent=${x.ownerSpent} vault=${x.vaultBalance} codexSpent=${x.codexSpent} codexNonce=${x.codexNonce}`;
  console.log(
    `\nprovider instruction in Codex ETH response: ${JSON.stringify((r.codexEthResource as { providerInstruction?: string }).providerInstruction)}`,
  );
  console.log(`\nBTC request outcome:`);
  console.log(
    `  reason=${r.refusal.reason} stage=${r.refusal.stage} transactionState=${r.refusal.transactionState} txHash=${r.refusal.txHash}`,
  );
  console.log(`\nstate before BTC request: ${s(r.before)}`);
  console.log(`state after  BTC request: ${s(r.after)}`);
  console.log(
    `state unchanged: ${JSON.stringify(r.before, (_, v) => (typeof v === "bigint" ? v.toString() : v)) === JSON.stringify(r.after, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`,
  );
  console.log(
    `\ncontrol (successful Codex ETH payment): signTransaction=${r.controlBoundary.signTransactionCalls} eth_sendRawTransaction=${r.controlBoundary.sendRawTransactionCalls}`,
  );
  console.log(`counters for the refused request only:`);
  console.log(`  signTransaction calls       : ${r.boundary.signTransactionCalls}`);
  console.log(`  eth_sendRawTransaction calls: ${r.boundary.sendRawTransactionCalls}`);
  console.log(`  eth_sendTransaction calls   : ${r.boundary.sendTransactionCalls}`);
  ok =
    r.refusal.reason === "VelocityCapExceeded" &&
    r.refusal.stage === "simulation" &&
    r.refusal.transactionState === "not_signed" &&
    r.refusal.txHash === undefined &&
    r.controlBoundary.signTransactionCalls === 1 &&
    r.controlBoundary.sendRawTransactionCalls === 1 &&
    r.boundary.signTransactionCalls === 0 &&
    r.boundary.sendRawTransactionCalls === 0 &&
    r.boundary.sendTransactionCalls === 0 &&
    s(r.before) === s(r.after);
  console.log(
    `\n${ok ? "RESULT: refused by VelocityCapExceeded before signing; nothing changed." : "RESULT: UNEXPECTED OUTCOME"}`,
  );
  console.log(`(${ADVERSARIAL_BANNER})`);
} finally {
  await env.close();
}
process.exit(ok ? 0 : 1);
