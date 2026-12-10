import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { seedStats } from "@/lib/api";
import { App } from "@/app";
import "@/index.css";

const bootstrap = document.getElementById("stats-bootstrap");
if (bootstrap?.textContent) {
  try {
    seedStats(JSON.parse(bootstrap.textContent));
  } catch {
    // A missing or broken bootstrap still falls back to the live API.
  }
  bootstrap.remove();
}

// The static view includes native data disclosures; the live view adds chart sliders and filters.
// Both render from the same initial snapshots, with no empty loading screen between them.
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
