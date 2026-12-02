import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { DemoView } from "./demo/DemoView.js";
import "./styles.css";

// `?view=demo` opens the presentation view (separate evidence tiers); the Owner Dashboard is unchanged.
const demo = new URLSearchParams(window.location.search).get("view") === "demo";
const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode>{demo ? <DemoView /> : <App />}</StrictMode>);
