/**
 * Small, presentational building blocks of the Dashboard design system (styles.css). They carry no state
 * beyond the URL hash of the current tab and never call an API.
 */
import { type ReactNode, useEffect, useState } from "react";
import { shortHex } from "./format.js";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

export function Badge(props: { tone?: Tone; children: ReactNode; plain?: boolean; title?: string }) {
  const cls = ["badge", props.tone && props.tone !== "neutral" ? props.tone : "", props.plain ? "plain" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <span className={cls} title={props.title}>
      {props.children}
    </span>
  );
}

/** Marks an action that opens the Owner's own wallet (a signature or a transaction). */
export function WalletMark() {
  return <span className="wallet-mark">Owner wallet</span>;
}

export function Notice(props: {
  tone?: Exclude<Tone, "neutral">;
  title?: ReactNode;
  children?: ReactNode;
  /** Errors and blocking states are announced to assistive technology. */
  alert?: boolean;
  testId?: string;
}) {
  return (
    <div
      className={`notice ${props.tone ?? ""}`}
      role={props.alert ? "alert" : undefined}
      data-testid={props.testId}
    >
      <div className="notice-body">
        {props.title && <div className="notice-title">{props.title}</div>}
        {props.children}
      </div>
    </div>
  );
}

export function PanelHead(props: { title: ReactNode; sub?: ReactNode; right?: ReactNode; level?: 2 | 3 }) {
  const H = props.level === 3 ? "h3" : "h2";
  return (
    <div className="panel-head">
      <div>
        <H style={props.level === 3 ? { margin: 0 } : undefined}>{props.title}</H>
        {props.sub && <p className="muted small">{props.sub}</p>}
      </div>
      {props.right}
    </div>
  );
}

export interface Step {
  title: string;
  hint?: ReactNode;
  wallet?: boolean;
}

/** Linear progress: steps before `current` are done, `current` is active (current = steps.length: all done). */
export function Stepper(props: { steps: Step[]; current: number; label: string }) {
  return (
    <ol className="stepper" aria-label={props.label}>
      {props.steps.map((s, i) => {
        const state = i < props.current ? "done" : i === props.current ? "current" : "todo";
        return (
          <li key={s.title} data-state={state} aria-current={state === "current" ? "step" : undefined}>
            <span className="t">
              {s.title}
              {s.wallet && <WalletMark />}
            </span>
            {s.hint && <span>{s.hint}</span>}
            <span className="sr-only">
              {state === "done" ? " (done)" : state === "current" ? " (current step)" : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** A full address with a short visible form; the full value stays selectable and in the tooltip. */
export function Addr(props: { value: string; full?: boolean; testId?: string }) {
  return (
    <code title={props.value} data-testid={props.testId}>
      {props.full ? props.value : shortHex(props.value)}
    </code>
  );
}

// ------------------------------------------------------------------ shell and tabs

export interface Tab {
  id: string;
  label: string;
  count?: number;
}

/** The current tab lives in the URL hash (#activity), so reloads and the back button keep it. */
export function useHashTab(tabs: Tab[]): string {
  const ids = tabs.map((t) => t.id);
  const read = () => {
    const h = typeof window === "undefined" ? "" : window.location.hash.slice(1);
    return ids.includes(h) ? h : (ids[0] ?? "");
  };
  const [tab, setTab] = useState(read);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-read when the set of tabs changes
  useEffect(() => {
    const on = () => setTab(read());
    on();
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, [ids.join(",")]);
  return tab;
}

export function Shell(props: {
  access?: "owner" | "viewer";
  identity?: ReactNode;
  actions?: ReactNode;
  tabs?: Tab[];
  current?: string;
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              P
            </span>
            ProofMeter
          </div>
          {props.identity && <div className="vault-id">{props.identity}</div>}
          <div className="topbar-actions">
            {props.access && (
              <span
                className={`role ${props.access}`}
                title={props.access === "viewer" ? "Read-only access" : undefined}
              >
                {props.access === "owner" ? "Owner" : "Viewer · read-only"}
              </span>
            )}
            {props.actions}
          </div>
        </div>
        {props.tabs && props.tabs.length > 1 && (
          <nav className="tabs" aria-label="Dashboard sections">
            {props.tabs.map((t) => (
              <a key={t.id} href={`#${t.id}`} aria-current={props.current === t.id ? "page" : undefined}>
                {t.label}
                {t.count ? (
                  <span className="count" title={`${t.count} need attention`}>
                    {t.count}
                  </span>
                ) : null}
              </a>
            ))}
          </nav>
        )}
      </header>
      <main className="content">{props.children}</main>
    </div>
  );
}

/** Vault identity for the top bar: network and vault address, both from the on-chain overview. */
export function VaultIdentity(props: { network?: string; chainId?: number; vault?: string }) {
  if (!props.vault) return null;
  return (
    <>
      <span className="hide-sm">{props.network ?? `Chain ${props.chainId}`}</span>
      <span className="sep hide-sm">/</span>
      <span>
        Vault <Addr value={props.vault} />
      </span>
    </>
  );
}
