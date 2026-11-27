import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { detectDesktopShell } from "./lib/desktopShell";
import { loadStoredSession, saveStoredSession } from "./lib/syncClient";
import "./styles.css";

async function boot() {
  const shell = await detectDesktopShell();
  if (shell?.paired) {
    // The desktop shell owns pairing and the token: talk to the same origin, token-less.
    const stored = loadStoredSession();
    const deviceId = shell.deviceId ?? "desktop";
    if (!stored || stored.mode !== "server" || stored.serverUrl !== "" || stored.deviceId !== deviceId) {
      saveStoredSession({
        mode: "server",
        serverUrl: "",
        serverName: shell.server ?? "Nota Bene",
        token: "",
        deviceId,
        role: stored?.role ?? "owner",
      });
    }
  } else if ("serviceWorker" in navigator && import.meta.env.PROD) {
    // The desktop app updates its bundle itself; a service worker would pin stale files.
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // Ignora em ambientes sem suporte a SW
      });
    });
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void boot();
