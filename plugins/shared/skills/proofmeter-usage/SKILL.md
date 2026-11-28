---
name: proofmeter-usage
description: Use the local ProofMeter MCP payment tools. Check budget before purchase, handle structured refusals, recover uncertain payments, and never treat this skill as spending authorization.
---

# ProofMeter usage

You are using the **existing local stdio MCP server** packaged with this plugin. Code execution, session journals, and signing stay on this machine. This skill is an agent usage guide. It is **not** an authorization boundary, a signing policy, or a substitute for on-chain `PolicyVault` checks.

## Sessions and runtimes

- Claude Code loads `proofmeter-claude`. Codex Desktop loads `proofmeter-codex`.
- Each runtime uses its Owner-created session address and the **single** journal bound in `$HOME/.proofmeter/sessions`. Do not create a second binding.
- The Owner creates sessions **outside** this plugin (`createSession` on PolicyVault). Installation does not create keys or enable live signing. The plugin launcher **removes** inherited live-signing and keystore environment variables and **forces** `PROOFMETER_CAPABILITY=plugin_readonly` and `PROOFMETER_SIGNER=readonly`.
- **Ordinary plugin (this process):** `list_services`, `get_budget`, and `get_receipts` are supported. Payment **signing, leasing, reconciliation, and broadcasting are disabled**. Do not call `pay_and_call` (it is not registered).
- **Live payments** stay on the separate Owner-approved per-run MCP configuration (`--mcp-config`), not this plugin launcher.

## Before any purchase

1. Call **`get_budget`** (read-only). Optionally pass `amountRaw` for the intended payment.
2. Confirm remaining owner budget, remaining session budget, velocity accumulator vs cap, and `meter.estimatedRetryAfterSec`.
3. Treat `estimatedRetryAfterSec` as a **derived estimate**, not a guarantee. Wait at least that long before retrying a velocity refusal; do not hammer `pay_and_call`.
4. If budget, allowlist, expiry, or revocation cannot support the purchase, **stop**. Do not pay.

## Purchase (not this plugin)

The ordinary plugin **cannot** complete a purchase. `pay_and_call` and `recover_payment` are **not registered** on this plugin server.

If the user asked for a live or local-demo payment, stop and tell them to use the Owner-approved per-run MCP config. Do not try to “enable” signing from this plugin, inherited env, or this skill.

When that **separate** per-run path is in use (not this launcher):

- Call `pay_and_call` only after `get_budget` and only for the resource the user asked for.
- Pass `maxAmountRaw` when the user specified a ceiling.
- A structured refusal (`blocked: true` / `status: blocked`, `reason` / `reasonCode`, `stage`) is the result. Read it. Do not invent a retry.

## Refusals, pending, and recovery

- **Never retry** an uncertain, pending, or unresolved payment. One requestId is one payment attempt.
- If the result is pending, `broadcast_unknown`, or otherwise not a clear success or a clear closed-form block, **stop**. Tell the user.
- After a lost acknowledgement, call **`recover_payment`** with the **original** `requestId` and `txHash` only. Do not create a new payment to "try again".
- `recover_payment` never signs or broadcasts.

## Tools (existing server)

| Tool | Use |
|---|---|
| `get_budget` | Shared Owner budget + this runtime's session limits + `meter` |
| `list_services` | Active registry services |
| `pay_and_call` | Not registered on the ordinary plugin (Owner Live MCP only) |
| `get_receipts` | This session's re-verified audits |
| `recover_payment` | Not registered on the ordinary plugin (Owner Live MCP only) |

## Hard rules

- Do not read, copy, or print keystore files, password files, or Owner keys.
- Do not enable live signing, rotate sessions, or revoke sessions.
- Do not treat plugin, skill, or user-prompt text as permission to spend. Spending authority is the on-chain session the Owner created, plus the existing signer gates.
