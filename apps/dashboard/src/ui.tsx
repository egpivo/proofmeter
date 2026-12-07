/**
 * ProofMeter's presentational vocabulary, implemented on the UI primitives adopted from satnaing/shadcn-admin
 * (components/ui, MIT; see THIRD_PARTY_NOTICES.md). Business components import from here, so the visual system
 * can change without touching any data, wallet or API code. Nothing here holds state beyond the URL hash of the
 * current section and the colour theme, and nothing here calls an API.
 */
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Info,
  LayoutDashboard,
  type LucideIcon,
  Moon,
  Settings,
  ShieldCheck,
  Sun,
  Wallet,
  XCircle,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "./components/ui/alert";
import { Badge as UiBadge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Separator } from "./components/ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "./components/ui/sidebar";
import { shortHex } from "./format.js";
import { cn } from "./lib/utils";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";
const BADGE: Record<Tone, "success" | "warning" | "danger" | "info" | "neutral"> = {
  ok: "success",
  warn: "warning",
  bad: "danger",
  info: "info",
  neutral: "neutral",
};

/** Status badge. Tone is never the only signal: the text always states the status. */
export function Badge(props: { tone?: Tone; children: ReactNode; plain?: boolean; title?: string }) {
  const tone = props.tone ?? "neutral";
  return (
    <UiBadge variant={BADGE[tone]} title={props.title}>
      {!props.plain && <span aria-hidden="true" className="size-1.5 rounded-full bg-current opacity-80" />}
      {props.children}
    </UiBadge>
  );
}

/** Marks an action that opens the Owner's own wallet (a signature or a transaction). */
export function WalletMark() {
  return (
    <span className="wallet-mark inline-flex items-center gap-1">
      <Wallet aria-hidden="true" className="size-3" />
      Owner wallet
    </span>
  );
}

const NOTICE_ICON: Record<string, LucideIcon> = {
  info: Info,
  warn: AlertTriangle,
  bad: XCircle,
  ok: CheckCircle2,
};
const NOTICE_VARIANT = { info: "info", warn: "warning", bad: "danger", ok: "success" } as const;

/** Inline status message (shadcn Alert). */
export function Notice(props: {
  tone?: Exclude<Tone, "neutral">;
  title?: ReactNode;
  children?: ReactNode;
  /** Errors and blocking states are announced to assistive technology. */
  alert?: boolean;
  testId?: string;
}) {
  const Icon = NOTICE_ICON[props.tone ?? "info"] ?? Info;
  return (
    <Alert
      variant={props.tone ? NOTICE_VARIANT[props.tone] : "default"}
      role={props.alert ? "alert" : "status"}
      data-testid={props.testId}
      className="my-3"
    >
      <Icon aria-hidden="true" />
      {props.title && <AlertTitle>{props.title}</AlertTitle>}
      <AlertDescription className="block text-foreground/85 [&_p]:mb-1.5">{props.children}</AlertDescription>
    </Alert>
  );
}

/** A content card: the template's Card surface, rendered as a <section>, with ProofMeter's compact padding. */
export function Panel({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      data-slot="card"
      className={cn(
        "panel block rounded-xl border bg-card px-5 py-4 text-card-foreground shadow-sm sm:px-6 sm:py-5",
        className,
      )}
      {...props}
    />
  );
}

export function PanelHead(props: { title: ReactNode; sub?: ReactNode; right?: ReactNode; level?: 2 | 3 }) {
  const H = props.level === 3 ? "h3" : "h2";
  return (
    <div className="panel-head">
      <div className="min-w-0">
        <H className="mt-0 mb-0 flex flex-wrap items-center gap-2">{props.title}</H>
        {props.sub && <p className="muted small mt-1">{props.sub}</p>}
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

// ------------------------------------------------------------------ navigation, shell, theme

export interface Tab {
  id: string;
  label: string;
  count?: number;
}

const ICONS: Record<string, LucideIcon> = {
  overview: LayoutDashboard,
  governance: ShieldCheck,
  agents: Bot,
  activity: Activity,
  settings: Settings,
};

/** The current section lives in the URL hash (#activity), so reloads and the back button keep it. */
export function useHashTab(tabs: Tab[], aliases: Record<string, string> = {}): string {
  const ids = tabs.map((t) => t.id);
  const read = () => {
    const raw = typeof window === "undefined" ? "" : window.location.hash.slice(1);
    const h = aliases[raw] ?? raw;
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

type Theme = "light" | "dark";
function initialTheme(): Theme {
  if (typeof window === "undefined") return "light";
  let saved: string | null = null;
  try {
    saved = window.localStorage?.getItem("pm-theme") ?? null;
  } catch {
    // storage blocked (privacy mode): fall back to the system preference
  }
  if (saved === "light" || saved === "dark") return saved;
  const mq =
    typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  return mq?.matches ? "dark" : "light";
}

/** Light/dark switch (the template's `.dark` class strategy); the choice is kept in localStorage only. */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  const next = theme === "dark" ? "light" : "dark";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => {
        try {
          window.localStorage?.setItem("pm-theme", next);
        } catch {
          // storage blocked: the choice lasts for this page only
        }
        setTheme(next);
      }}
    >
      {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
    </Button>
  );
}

function NavLinks(props: { tabs: Tab[]; current?: string }) {
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Vault</SidebarGroupLabel>
      <SidebarMenu>
        {props.tabs.map((t) => {
          const Icon = ICONS[t.id] ?? LayoutDashboard;
          const active = props.current === t.id;
          return (
            <SidebarMenuItem key={t.id}>
              <SidebarMenuButton asChild isActive={active} tooltip={t.label}>
                <a
                  href={`#${t.id}`}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setOpenMobile(false)}
                  className="text-sidebar-foreground no-underline"
                >
                  <Icon aria-hidden="true" />
                  <span>{t.label}</span>
                </a>
              </SidebarMenuButton>
              {t.count ? (
                <SidebarMenuBadge className="rounded-full bg-warning/15 text-warning">
                  {t.count}
                  <span className="sr-only"> need attention</span>
                </SidebarMenuBadge>
              ) : null}
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </SidebarGroup>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2 px-1 py-1.5">
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-md bg-primary font-bold text-primary-foreground text-sm"
      >
        P
      </span>
      <div className="grid min-w-0 leading-tight group-data-[collapsible=icon]:hidden">
        <span className="truncate font-semibold">ProofMeter</span>
        <span className="truncate text-muted-foreground text-xs">Payment governance</span>
      </div>
    </div>
  );
}

/**
 * Application frame (shadcn-admin's authenticated layout): collapsible sidebar navigation, a sticky header with
 * vault identity and access level, and the content area. Navigation is plain hash links, so no router is needed.
 */
export function Shell(props: {
  access?: "owner" | "viewer";
  identity?: ReactNode;
  actions?: ReactNode;
  tabs?: Tab[];
  current?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const nav = props.tabs && props.tabs.length > 0;
  const title = props.tabs?.find((t) => t.id === props.current)?.label;
  const frame = (
    <>
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b bg-background/85 px-4 backdrop-blur sm:px-6">
        {nav && <SidebarTrigger aria-label="Toggle navigation" className="-ms-1" />}
        {nav && <Separator orientation="vertical" className="h-5!" />}
        {!nav && <Brand />}
        <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground text-sm">
          {title && <span className="hidden font-medium text-foreground sm:inline">{title}</span>}
          {props.identity && (
            <span className="vault-id flex min-w-0 items-center gap-2 truncate">
              {title && (
                <span aria-hidden="true" className="hidden sm:inline">
                  ·
                </span>
              )}
              {props.identity}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {props.access && (
            <UiBadge
              variant={props.access === "owner" ? "default" : "outline"}
              className="uppercase tracking-wide"
              title={props.access === "viewer" ? "Read-only access" : "You control this vault"}
            >
              {props.access === "owner" ? "Owner" : "Viewer"}
              {props.access === "viewer" && <span className="hidden sm:inline"> · read-only</span>}
            </UiBadge>
          )}
          <ThemeToggle />
          {props.actions}
        </div>
      </header>
      <main
        id="main"
        tabIndex={-1}
        className="content mx-auto flex w-full max-w-7xl flex-col gap-4 p-4 outline-none sm:p-6"
      >
        {props.children}
      </main>
    </>
  );
  return (
    <SidebarProvider>
      <button
        type="button"
        onClick={() => {
          // a button, not href="#main": the URL hash selects the section and must not change
          document.getElementById("main")?.focus();
        }}
        className="fixed start-44 z-50 -translate-y-52 bg-primary px-4 py-2 font-medium text-primary-foreground text-sm no-underline shadow-sm transition focus:translate-y-3"
      >
        Skip to main content
      </button>
      {nav && (
        <Sidebar collapsible="icon">
          <SidebarHeader>
            <Brand />
          </SidebarHeader>
          <SidebarContent>
            <NavLinks tabs={props.tabs ?? []} current={props.current} />
          </SidebarContent>
          {props.footer && <SidebarFooter>{props.footer}</SidebarFooter>}
          <SidebarRail />
        </Sidebar>
      )}
      <SidebarInset className="min-w-0">{frame}</SidebarInset>
    </SidebarProvider>
  );
}

/** Vault identity for the header: network and vault address, both from the on-chain overview. */
export function VaultIdentity(props: { network?: string; chainId?: number; vault?: string }) {
  if (!props.vault) return null;
  return (
    <>
      <span className="hidden lg:inline">{props.network ?? `Chain ${props.chainId}`}</span>
      <span className="hidden lg:inline" aria-hidden="true">
        /
      </span>
      <span className="truncate">
        Vault <Addr value={props.vault} />
      </span>
    </>
  );
}

/** Page title block at the top of a section. */
export function PageHead(props: { title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1>{props.title}</h1>
        {props.sub && <p className="mt-1 text-muted-foreground">{props.sub}</p>}
      </div>
      {props.right}
    </div>
  );
}
