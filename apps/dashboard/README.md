# dashboard

The Owner Dashboard is an operational view, not a marketing site. It reads only aggregated data from the ops API (`packages/ops-indexer`, proxied at `/ops`) and never shows raw logs or traces.

## Visual blocks (above the tables)
- **Shared budget bar:** one bar normalized to OwnerCap. Coloured segments are cumulative verified Receipt spending per runtime, aggregated across all session generations; grey is remaining; a marker shows the cap. The bar is reconciled against on-chain `ownerSpent`, and the page states any discrepancy or indexer lag explicitly.
- **Velocity gauge:** current accumulator against the tier-0 cap (on-chain), with a small decay curve labelled *derived projection assuming no new payments*. It turns red while the latest `VelocityCapExceeded` attempt of a runtime is unresolved (off-chain telemetry: amount, reason, stage). It clears after that runtime's next successful on-chain payment.
- **Timeline** (`/ops/timeline`), merged chronologically:
  - on-chain Receipts and revocations, linking to their transaction;
  - off-chain blocked or failed attempts; one without a tx hash links to the vault address page as "No transaction broadcast — off-chain simulation";
  - derived annotations: a retry after velocity recovery, and payments continuing after another runtime's revocation.
  - "After" is decided by chain position, not by the second. Successful attempts are not duplicated from telemetry.

## Sections
- **Exceptions and summaries.** Every item is tagged **On-chain fact**, **Off-chain observed attempt** or **Derived summary**.
- **Budget (on-chain):** vault balance, owner cap, spent, remaining, accumulator, velocity cap and half-life, and recent spend over 10 and 60 minutes.
- **Sessions:** address, generation, per-tx cap, session cap, spent, remaining (with %), expiry and status, plus **Revoke…**.
- **Receipts:** time, runtime, service, amount, request ID, explorer link, and the Receipt ↔ Transfer verification status.

## Summary rules
Defined in `packages/shared/src/summaries.ts`; the thresholds are configurable. Production defaults are used unless the ops API sets `PROOFMETER_SUMMARY_PROFILE=demo` (300 s window, 900 s baseline, ≥ 3 observations, 3×). See [DEMO_RUNBOOK](../../docs/DEMO_RUNBOOK.md).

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
