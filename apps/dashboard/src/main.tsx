import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { DemoView } from "./demo/DemoView.js";
import { TenantApp, tenantConfigFromEnv } from "./tenant/TenantApp.js";
import "./styles.css";

// `?view=demo` opens the public presentation view (static evidence tiers, no sign-in). Otherwise: when Auth0
// is configured (VITE_AUTH0_DOMAIN / _CLIENT_ID / _AUDIENCE) the multi-tenant Owner Dashboard with sign-in;
// without that configuration, the original single-vault Owner Dashboard, unchanged.
const demo = new URLSearchParams(window.location.search).get("view") === "demo";
const tenant = tenantConfigFromEnv(import.meta.env as Record<string, string | undefined>);
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>{demo ? <DemoView /> : tenant ? <TenantApp config={tenant} /> : <App />}</StrictMode>,
  );
