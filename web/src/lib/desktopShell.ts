/**
 * Integration with the SelfStream desktop shell (packages/desktop-shell).
 *
 * Inside the desktop app the UI is served by a loopback gateway on 127.0.0.1 that owns
 * pairing and injects the device token, so the web app talks to the same origin without a
 * token of its own. In a browser this probe is skipped and nothing changes.
 */
export interface DesktopShellSession {
  shell: true;
  app: string;
  paired: boolean;
  server: string | null;
  deviceId: string | null;
}

let current: DesktopShellSession | null = null;

export async function detectDesktopShell(): Promise<DesktopShellSession | null> {
  if (location.hostname !== "127.0.0.1") return null;
  try {
    const res = await fetch("/__shell/session", { cache: "no-store" });
    if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return null;
    const data = (await res.json()) as Partial<DesktopShellSession>;
    current = data.shell === true ? (data as DesktopShellSession) : null;
  } catch {
    current = null;
  }
  return current;
}

export function desktopShell(): DesktopShellSession | null {
  return current;
}

/** Forgets this device's pairing; the shell then shows its own pairing screen. */
export async function unpairDesktop(): Promise<void> {
  await fetch("/__shell/api/unpair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}
