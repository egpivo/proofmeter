/**
 * Register an EXISTING PolicyVault deployment or an EXISTING Codex session with the tenant registry.
 * Registration only: these paths never touch the wallet (no signature, no transaction) and never change any
 * on-chain policy. The Tenant API re-verifies everything on chain (Owner/deployer, runtime identity, immutables
 * and finality for the vault; existence, revocation and the service allowlist for the session) and is the only
 * authority. The client checks are only input hygiene.
 */
import { useState } from "react";
import { type Address, getAddress } from "viem";
import { validateSessionAddress } from "./flow.js";
import { type TenantApi, TenantApiError } from "./tenantApi.js";

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export class ImportInputError extends Error {}

export async function importExistingVault(
  api: TenantApi,
  rawDeployTx: string,
): Promise<{ vault: string; deployBlock: string }> {
  const deployTx = rawDeployTx.trim();
  if (!TX_HASH.test(deployTx))
    throw new ImportInputError(
      "Enter the vault's deployment transaction hash (0x followed by 64 hex characters).",
    );
  return api.post("/api/onboarding/vault", { deployTx: deployTx.toLowerCase() });
}

export async function importExistingSession(
  api: TenantApi,
  rawSession: string,
  ctx: { owner: Address; vault: Address },
): Promise<{ session: string; vault: string }> {
  const check = validateSessionAddress(rawSession, ctx);
  if (!check.ok) throw new ImportInputError(check.error);
  return api.post("/api/onboarding/session", { sessionAddress: getAddress(check.address) });
}

/** Server refusals shown as-is (code), so a wrong-owner, unfinalized or revoked object is never "fixed" here. */
export function importErrorText(e: unknown): string {
  if (e instanceof ImportInputError) return e.message;
  if (e instanceof TenantApiError)
    return `Registration refused: ${e.code} (HTTP ${e.status}). Nothing was changed.`;
  return "Registration failed (network). Nothing was sent from your wallet; try again.";
}

function ImportForm(props: {
  title: string;
  hint: string;
  placeholder: string;
  submitLabel: string;
  onSubmit: (value: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  return (
    <details className="import-existing">
      <summary>{props.title}</summary>
      <p className="muted">{props.hint}</p>
      <label>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={props.placeholder} />
      </label>{" "}
      <button
        type="button"
        disabled={busy || value.trim() === ""}
        onClick={async () => {
          setBusy(true);
          setErr(undefined);
          try {
            await props.onSubmit(value);
            props.onDone();
          } catch (e) {
            setErr(importErrorText(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {props.submitLabel}
      </button>
      {err && <p className="err">{err}</p>}
    </details>
  );
}

export function ImportVaultForm(props: { api: TenantApi; onDone: () => void }) {
  return (
    <ImportForm
      title="Already deployed a PolicyVault? Register it instead"
      hint="Paste the transaction that deployed your vault from your proven Owner wallet. ProofMeter verifies the deployer, contract identity and finality on chain. No wallet signature and no transaction."
      placeholder="0x… deployment transaction hash"
      submitLabel="Register existing vault"
      onSubmit={(v) => importExistingVault(props.api, v)}
      onDone={props.onDone}
    />
  );
}

export function ImportSessionForm(props: {
  api: TenantApi;
  owner: Address;
  vault: Address;
  onDone: () => void;
}) {
  return (
    <ImportForm
      title="Session already created on this vault? Register it instead"
      hint="Paste the public address of a session your vault already has. ProofMeter checks on chain that it exists, is not revoked and may pay for the service. Your current policies are kept as they are. No wallet signature and no transaction."
      placeholder="0x… session public address"
      submitLabel="Register existing session"
      onSubmit={(v) => importExistingSession(props.api, v, { owner: props.owner, vault: props.vault })}
      onDone={props.onDone}
    />
  );
}
