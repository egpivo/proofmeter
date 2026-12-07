/**
 * Register an EXISTING PolicyVault deployment or an EXISTING Codex session with the tenant registry.
 * Registration only: these paths never touch the wallet (no signature, no transaction) and never change any
 * on-chain policy. The Tenant API re-verifies everything on chain (Owner/deployer, runtime identity, immutables
 * and finality for the vault; existence, revocation and the service allowlist for the session) and is the only
 * authority. The client checks are only input hygiene.
 *
 * Safety rules:
 * - Mutual exclusion: no import { Button } from "../components/ui/button";
import while a transaction step is busy or a durable record from this browser is still
 *   submitting/submitted (also after reload), and no transaction action while an import is in flight.
 * - Exactly one POST per click, never retried. When the outcome is unclear (network, 5xx, 408/429, or an
 *   "already registered" answer) the account state is read back from /api/me before anything else is offered.
 */
import { useState } from "react";
import { type Address, getAddress, isAddressEqual } from "viem";
import { Button } from "../components/ui/button";
import { validateSessionAddress } from "./flow.js";
import { type Me, type TenantApi, TenantApiError } from "./tenantApi.js";

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const NO_WALLET = "This import sent no wallet transaction.";

export class ImportInputError extends Error {}
/** The server definitively refused this registration (the server's code is kept as-is). */
export class ImportRefusedError extends Error {
  constructor(readonly refusal: TenantApiError) {
    super(`Registration refused: ${refusal.code} (HTTP ${refusal.status}). ${NO_WALLET}`);
  }
}
/** The registration outcome could not be established; the account was read back and does not show it. */
export class ImportUncertainError extends Error {}

// ------------------------------------------------------------------ mutual exclusion
export interface ImportGuardInput {
  /** A transaction action of the onboarding page is running (wallet open, review, check). */
  busy: boolean;
  /** Durable progress storage is unreadable or flagged: the transaction state is unknown. */
  storageProblem: boolean;
  /** Durable step records of this browser for the current step (survive reloads). */
  records: Array<{ id: string; status: string }>;
  /** Deploy step: a confirmed own deployment is registered by its watcher, never imported in parallel. */
  confirmedBlocks?: boolean;
}

/** Why an import must not start now, or undefined when it may. */
export function importBlockedReason(g: ImportGuardInput): string | undefined {
  if (g.busy) return "Wait until the current step has finished.";
  if (g.storageProblem)
    return "Your saved transaction progress needs attention first (see above). Registration is paused.";
  const open = g.records.filter((r) => r.status === "submitting" || r.status === "submitted");
  if (open.length > 0)
    return `A transaction from this browser is still unresolved (${open.map((r) => r.id).join(", ")}). Resolve it above before registering.`;
  if (g.confirmedBlocks && g.records.some((r) => r.status === "confirmed"))
    return "This browser already recorded your own deployment; it is registered automatically above.";
  return undefined;
}

// ------------------------------------------------------------------ registration with read-back
/** Answers that leave the result unclear: transport, server-side and throttling failures. */
function uncertain(e: unknown): boolean {
  if (!(e instanceof TenantApiError)) return true; // network: the request may or may not have arrived
  return e.status >= 500 || e.status === 408 || e.status === 429;
}

async function registerOnce(
  api: TenantApi,
  path: string,
  body: Record<string, unknown>,
  alreadyCodes: ReadonlySet<string>,
  isRegistered: (me: Me) => boolean,
): Promise<"registered"> {
  let failure: unknown;
  try {
    await api.post(path, body);
    return "registered";
  } catch (e) {
    if (e instanceof TenantApiError && !uncertain(e) && !alreadyCodes.has(e.code))
      throw new ImportRefusedError(e);
    failure = e;
  }
  // unclear (or "already registered"): read the account back; never POST again from here
  let me: Me;
  try {
    me = await api.get<Me>("/api/me");
  } catch {
    throw new ImportUncertainError(
      `The registration result is unknown and your account could not be checked. ${NO_WALLET} Reload the page to see your account before trying again.`,
    );
  }
  if (isRegistered(me)) return "registered";
  if (failure instanceof TenantApiError && alreadyCodes.has(failure.code))
    throw new ImportRefusedError(failure);
  throw new ImportUncertainError(
    `The registration result was unclear; your account was checked and does not show it registered. ${NO_WALLET} You can try again.`,
  );
}

const VAULT_ALREADY = new Set(["vault_already_registered", "deploy_tx_already_registered"]);
const SESSION_ALREADY = new Set(["session_already_registered", "active_session_exists"]);

export async function importExistingVault(api: TenantApi, rawDeployTx: string): Promise<"registered"> {
  const deployTx = rawDeployTx.trim().toLowerCase();
  if (!TX_HASH.test(deployTx))
    throw new ImportInputError(
      "Enter the vault's deployment transaction hash (0x followed by 64 hex characters).",
    );
  return registerOnce(
    api,
    "/api/onboarding/vault",
    { deployTx },
    VAULT_ALREADY,
    (me) => me.vault?.deployTx?.toLowerCase() === deployTx,
  );
}

export async function importExistingSession(
  api: TenantApi,
  rawSession: string,
  ctx: { owner: Address; vault: Address },
): Promise<"registered"> {
  const check = validateSessionAddress(rawSession, ctx);
  if (!check.ok) throw new ImportInputError(check.error);
  const session = getAddress(check.address);
  return registerOnce(api, "/api/onboarding/session", { sessionAddress: session }, SESSION_ALREADY, (me) =>
    me.sessions.some((s) => s.revokedAt === null && isAddressEqual(s.address as Address, session)),
  );
}

export function importErrorText(e: unknown): string {
  if (e instanceof ImportInputError || e instanceof ImportRefusedError || e instanceof ImportUncertainError)
    return e.message;
  return `Registration failed unexpectedly. ${NO_WALLET} Reload the page to see your account before trying again.`;
}

// ------------------------------------------------------------------ UI
interface ImportFormProps {
  /** When set, the import is unavailable and this explains why (transaction step busy or unresolved). */
  blockedReason?: string;
  /** Lets the onboarding page lock its transaction actions while a registration request is in flight. */
  onBusyChange?: (busy: boolean) => void;
  onDone: () => void;
}

function ImportForm(
  props: ImportFormProps & {
    title: string;
    hint: string;
    placeholder: string;
    submitLabel: string;
    onSubmit: (value: string) => Promise<unknown>;
  },
) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const blocked = props.blockedReason;
  return (
    <details className="import-existing">
      <summary>{props.title}</summary>
      <p className="muted">{props.hint}</p>
      {blocked && <p className="err">{blocked}</p>}
      <label>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={props.placeholder} />
      </label>{" "}
      <Button
        variant="outline"
        type="button"
        disabled={busy || !!blocked || value.trim() === ""}
        onClick={async () => {
          if (busy || props.blockedReason) return;
          setBusy(true);
          props.onBusyChange?.(true);
          setErr(undefined);
          try {
            await props.onSubmit(value);
            props.onDone();
          } catch (e) {
            setErr(importErrorText(e));
          } finally {
            setBusy(false);
            props.onBusyChange?.(false);
          }
        }}
      >
        {busy ? "Registering…" : props.submitLabel}
      </Button>
      {err && <p className="err">{err}</p>}
    </details>
  );
}

export function ImportVaultForm(props: ImportFormProps & { api: TenantApi }) {
  return (
    <ImportForm
      {...props}
      title="Already deployed a PolicyVault? Register it instead"
      hint="Paste the transaction that deployed your vault from your proven Owner wallet. ProofMeter verifies the deployer, contract identity and finality on chain. No wallet signature and no transaction."
      placeholder="0x… deployment transaction hash"
      submitLabel="Register existing vault"
      onSubmit={(v) => importExistingVault(props.api, v)}
    />
  );
}

export function ImportSessionForm(
  props: ImportFormProps & { api: TenantApi; owner: Address; vault: Address },
) {
  return (
    <ImportForm
      {...props}
      title="Session already created on this vault? Register it instead"
      hint="Paste the public address of a session your vault already has. ProofMeter checks on chain that it exists, is not revoked and may pay for the service. Your current policies are kept as they are. No wallet signature and no transaction."
      placeholder="0x… session public address"
      submitLabel="Register existing session"
      onSubmit={(v) => importExistingSession(props.api, v, { owner: props.owner, vault: props.vault })}
    />
  );
}
