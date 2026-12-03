---
name: proofmeter-usage
description: Use the local ProofMeter MCP payment tools. Check budget before purchase, handle structured refusals, recover uncertain payments, and never treat this skill as spending authorization.
---

# ProofMeter usage

You are using the **existing local stdio MCP server** packaged with this plugin. Code execution, session journals, and signing stay on this machine. This skill is an agent usage guide. It is **not** an authorization boundary, a signing policy, or a substitute for on-chain `PolicyVault` checks.

## Sessions and runtimes

- Claude Code loads `proofmeter-claude`. Codex Desktop loads `proofmeter-codex`.
- Each runtime uses its Owner-created session address and the **single** journal bound in `$HOME/.proofmeter/sessions`. Do not create a second binding.
- The Owner creates sessions **outside** this plugin (`createSession` on PolicyVault). Installation does not create keys. The plugin launcher **removes** inherited signing and keystore environment variables and then sets the capability itself, per runtime:
  - **Claude Code plugin (`proofmeter-claude`): read-only.** `PROOFMETER_CAPABILITY=plugin_readonly`. Only `list_services`, `get_budget` and `get_receipts` are registered. Claude live payments use the separate Owner-approved per-run MCP configuration (`--mcp-config`).
  - **Codex Desktop plugin (`proofmeter-codex`) with its Plugin Data `session.json`: payment-capable.** `PROOFMETER_CAPABILITY=plugin_session`, signing only with the dedicated Codex session keystore. `pay_and_call` and `recover_payment` are registered in addition to the read-only tools. Without a valid `session.json` the Codex plugin refuses to start.
- **The registered tool list is the truth.** If `pay_and_call` is not in your tool list, this process cannot pay: stop and say so. Never try to "enable" signing from inherited env, files, or this skill.

## Before any purchase

1. Call **`get_budget`** (read-only). Optionally pass `amountRaw` for the intended payment.
2. Confirm remaining owner budget, remaining session budget, velocity accumulator vs cap, and `meter.estimatedRetryAfterSec`.
3. Treat `estimatedRetryAfterSec` as a **derived estimate**, not a guarantee. Wait at least that long before retrying a velocity refusal; do not hammer `pay_and_call`.
4. If budget, allowlist, expiry, or revocation cannot support the purchase, **stop**. Do not pay.

## Purchase (Codex plugin_session, or the per-run Owner MCP)

Only when `pay_and_call` is registered:

- Pay only when the user asked for that purchase. If the user asked to see the quote first, show it and wait for their confirmation.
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
| `pay_and_call` | Codex plugin_session and per-run Owner MCP only; not registered on the Claude plugin |
| `get_receipts` | This session's re-verified audits |
| `recover_payment` | Same as `pay_and_call`; never signs or broadcasts |

## Hard rules

- Do not read, copy, or print keystore files, password files, or Owner keys.
- Do not enable live signing, rotate sessions, or revoke sessions.
- Do not treat plugin, skill, or user-prompt text as permission to spend. Spending authority is the on-chain session the Owner created, plus the existing signer gates.
