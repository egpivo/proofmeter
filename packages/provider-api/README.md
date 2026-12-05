# provider-api

A Fastify provider that sells deterministic demo market data through an **x402-style** HTTP 402 flow, settled by `PolicyVault.pay`. This is not an official x402 facilitator integration. The provider is read-only: it never signs or sends transactions.

## Flow
1. `GET /v1/market-data/:symbol` with no payment headers returns **402**. The body is `{ error: "payment_required", flow: "x402-style", requirement }` and contains:
   - chainId, token (address and decimals), vault, serviceId, serviceVersion, amountRaw and payee, all read from the ServiceRegistry at quote time;
   - a fresh random bytes32 `requestId`;
   - the exact `pay(...)` signature and arguments (tier 0: zero attestation and `0x` signature);
   - with optional Owner approval enabled (multi-tenant, P1, off by default): `approval: { intentId, intentHash, expiresAt, status }`. This is a reference to the payment intent the Provider created from its own quote. It is not proof of approval.
2. The client pays through the vault. Before signing, a hosted plugin reads `GET /v1/approvals/:requestId`. By default the answer is `{ approvalRequired: false }` and the agent pays autonomously, within the PolicyVault's on-chain caps and velocity limits. With approval enabled, the plugin:
   - takes the intent the server returned;
   - recomputes the intent hash from its own quote;
   - consumes the Owner's approval once with `POST /v1/approvals/:requestId/consume`.

   Only the Owner approves, in the Dashboard (`POST /api/approvals/:intentId/approve`). This surface answers 403 to any approve or reject attempt. One server-side switch controls both the plugin's gate and the delivery backstop: `PROOFMETER_REQUIRE_APPROVAL=1` (cloud backend: `REQUIRE_PAYMENT_APPROVAL=1`). When on, every quote creates an intent and a claim is delivered only if its approval was consumed. Unset or `0` means off. Any other value, `1` without `PROOFMETER_APPROVALS_DB`, `PROOFMETER_APPROVALS_DB` without `1`, or either variable outside multi-tenant mode stops startup. Approval does not stop a modified plugin from paying on chain (it only withholds delivery); the PolicyVault limits are what protect funds.
3. The client retries with `x-proofmeter-request-id` and `x-proofmeter-tx` headers.
4. The provider runs `verifyPayment` (from `@proofmeter/shared`), which only reads the chain:
   - the tx is successful and has enough confirmations, on the configured chain, sent to the vault;
   - exactly one vault `Receipt`, with matching requestId, serviceId, amount, serviceVersion and payee;
   - the Receipt's session equals `tx.from`;
   - exactly one token `Transfer(vault → payee, amount)` in the same tx;
   - the requestId belongs to this resource and has not been settled by another tx.
5. On success: **200** with `{ data, audit }`, where `audit` follows the `proofmeter.audit/v1` schema.

| Situation | Response |
|---|---|
| Unknown requestId | 400 |
| Tx not mined / not enough confirmations | 402 `payment_not_confirmed` |
| Any failed check | 402 `payment_verification_failed` with `failedChecks` |
| requestId used for another resource, already claimed by another tx, or a tx reused for another quote | 409 |
| Same (requestId, tx) claimed again | 200 with the stored body and header `x-proofmeter-idempotent-replay: true` |

`GET /v1/audits/:requestId` returns the stored audit JSON.

## Persistence
- `PROVIDER_DB`: quotes and deliveries. `tx_hash` is UNIQUE, and settlement is an atomic conditional UPDATE.
- `OPS_DB`: structured payment-attempt telemetry (`source: provider-api`).

## Run
```bash
pnpm build
PROOFMETER_PROVIDER_MODE=single-vault PROOFMETER_NETWORK_JSON=.proofmeter/local-network.json PORT=8402 node packages/provider-api/dist/server.js
```
Without `PROOFMETER_NETWORK_JSON` it targets the frozen Aevum Testnet deployment (read-only).

## Limits
- Data is a labelled deterministic fixture, not real market data.
- A Receipt proves payment and authorization, not data correctness. The audit says so explicitly.
