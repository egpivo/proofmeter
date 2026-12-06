# Owner guide: hosted Claude session (Claude Web and Mobile)

> **Status: pending.** Everything in this guide requires PR #45 merged and deployed with `HOSTED_SIGNER_KEK` set, and the remote MCP enabled. It has been exercised only on local Anvil. Do each on-chain step only with your own explicit approval.

You keep the Owner key in your own wallet. The server generates and holds only the **Claude session key** (sealed with AES-256-GCM); you never see or send it. Your PolicyVault's on-chain caps are the final limit on what Claude can spend.

## Prerequisites
- Signed in to the Dashboard with Auth0, Owner wallet proven, vault registered and verified (the normal Codex onboarding steps 1–2).
- Owner wallet on QDay Aevum Testnet (chain 44005), with tQDAY for gas.
- Backend configured: `HOSTED_SIGNER_KEK` (secret), `HOSTED_SIGNER_LIVE_CHAIN=44005`, `MCP_PUBLIC_URL`, `MCP_OAUTH_CLIENT_IDS`; optional `HOSTED_MAX_PAYMENT_RAW` (default 10000), `HOSTED_MAX_FEE_WEI` (2e15), `HOSTED_MAX_SIGNATURES` (50; **1 proposed for the demo**: the session can then sign once in its lifetime, and a failed broadcast still uses it).
- Auth0: the API grants `proofmeter.pay` to the Claude connector client. (Not in the repository; confirm before starting.)

On `main` and #45 there is **no Dashboard button** for steps 1, 4 and discard. The dependent branch `feat/claude-session-onboarding` adds a Claude session panel that performs them with your existing Dashboard sign-in. Never extract or copy an Auth0 bearer token. Until that branch is merged, the endpoints below are reference only. With it: refreshing or switching browsers resumes the same prepared key (`GET /api/hosted-session/pending`); preparing again while a key is pending is refused (`hosted_key_pending`); and discarding a key whose address was created on chain or holds gas needs an explicit acknowledgement. An on-chain-authorized session should also be revoked, and gas sent to it can't be recovered.

## 1. Prepare
`POST /api/hosted-session/prepare` (no body)

Returns `{ runtime: "claude", sessionAddress, vault, chainId: 44005 }`. Record `sessionAddress`. Nothing is active yet.

## 2. createSession (Owner wallet, on chain)
From your Owner wallet call:

```
PolicyVault.createSession(sessionAddress, perTxCap, sessionCap, expiry, [marketDataServiceId])
```

- Choose caps for the demo, e.g. `perTxCap = 10000` (matches the signer ceiling), and a small `sessionCap`.
- `expiry` must be in the future; the allowlist must include the market-data service.
- Use a legacy (type 0) transaction on Aevum. Wait for confirmation.

Independent of Codex: the Codex session keeps its own caps; both share the OwnerCap and the velocity accumulator.

## 3. Gas funding
The Claude session key sends its own `pay()` transactions, so its address needs tQDAY. Send a small native transfer from your wallet to `sessionAddress` (each payment observed ≈155–160k gas; the signer refuses a fee above `HOSTED_MAX_FEE_WEI`). Check the balance on the explorer. The Dashboard does not show it.

## 4. Register
`POST /api/hosted-session/register` with `{ "sessionAddress": "0x…" }`

The server checks the prepared key, the chain id, and the on-chain session (exists, not revoked, not expired, service allowed). Returns `{ runtime: "claude", custody: "hosted" }`. The Dashboard then lists the session as **Claude**.

If you abandon a prepared key before registering: `POST /api/hosted-session/discard` (deletes it).

## 5. Connect Claude
In Claude (Web, then Mobile, same account) add the ProofMeter connector at `MCP_PUBLIC_URL` and sign in with the same Auth0 identity. With a `proofmeter.pay` token, the tools are `list_services`, `get_budget`, `get_receipts`, `pay_and_call`, `recover_payment`. Without it, read-only.

## 6. Revoke
1. Dashboard → Sessions → **Revoke…** on the Claude row. Your wallet sends `revokeSession` (confirm it).
2. The Dashboard then records it via `POST /api/sessions/revoke`. The response reports `revokedOnChain`, `revokedAt` and `hostedKey` (`deleted` / `already_deleted`); the Dashboard does not display `hostedKey`.
3. Claude falls back to the Codex session **read-only**: no payment tool.

Revoking on chain is what stops spending; it takes effect immediately whatever the server does.

## Error codes you may see
`hosted_signer_disabled` (feature off), `hosted_key_not_prepared`, `chain_mismatch`, `active_session_exists` (a Claude session is already active: revoke first), `not_revoked_on_chain`, `signature_budget_exhausted` (fuse), `deployment_unverified`.

## Limits to state honestly
- Your Cloudflare account holds the sealed key and the KEK; whoever controls both Worker code and secrets can use the session key, up to its on-chain caps.
- Per-payment Owner approval is off by default: Claude can spend up to the session caps without asking.
