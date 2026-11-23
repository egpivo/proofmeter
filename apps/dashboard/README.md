# dashboard

The Owner Dashboard is an operational view, not a marketing site. It reads only aggregated data from the ops API (`packages/ops-indexer`, proxied at `/ops`) and never shows raw logs or traces.

## Sections
- **Exceptions and summaries.** Every item is tagged **On-chain fact**, **Off-chain observed attempt** or **Derived summary**.
- **Budget (on-chain):** vault balance, owner cap, spent, remaining, accumulator, velocity cap and half-life, and recent spend over 10 and 60 minutes.
- **Sessions:** address, generation, per-tx cap, session cap, spent, remaining (with %), expiry and status, plus **Revoke…**.
- **Receipts:** time, runtime, service, amount, request ID, explorer link, and the Receipt ↔ Transfer verification status.

## Summary rules
Defined in `packages/shared/src/summaries.ts`; the thresholds are configurable.

| Rule | Definition | Source tag |
|---|---|---|
| R1 rate | Spend in `[now−10m, now)` ÷ (spend in `[now−70m, now−10m)` ÷ 6). Needs ≥ 3 baseline receipts and a non-zero baseline, otherwise shows **"Insufficient baseline"**. Exception at ≥ 3× | derived |
| R2 session budget | `floor((cap − spent) / cap × 100)`. Exception at ≤ 20% | derived |
| R3 owner cap exhausted | `ownerSpent ≥ ownerCap > 0` | on-chain |
| R4 revocations | `SessionKeyRevoked` events | on-chain |
| R5 blocked attempts | Count of `outcome = blocked` telemetry by reason over the last 60 minutes | off-chain telemetry (failed transactions emit no Receipt) |

## Revoke
Revoke requires all four of the following (`checkRevokeAuthorization`):
1. An injected wallet (`window.ethereum`).
2. The wallet on the configured chain (44005 for Aevum).
3. The connected address equal to `PolicyVault.owner()`, re-read through the wallet.
4. Explicit confirmation.

It sends `revokeSession` from the wallet, using legacy type 0 on Aevum. Nothing is stored in browser storage and no key is ever handled by the page.

## Run
```bash
OPS_API_URL=http://127.0.0.1:8403 pnpm --filter @proofmeter/dashboard dev
```
