import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseHubRoute } from "./pairing-routes.js";

const run = promisify(execFile);

export function meshOriginFromStatus(raw: string, port = 8530): string | undefined {
  const status = JSON.parse(raw) as {
    BackendState?: string;
    MagicDNSSuffix?: string;
    CurrentTailnet?: { MagicDNSSuffix?: string; MagicDNSEnabled?: boolean };
    Self?: { DNSName?: string; HostName?: string };
  };
  const suffix = (status.CurrentTailnet?.MagicDNSSuffix || status.MagicDNSSuffix)
    ?.toLowerCase().replace(/^\.+|\.+$/g, "");
  if (status.BackendState !== "Running" || status.CurrentTailnet?.MagicDNSEnabled === false || !suffix) return;
  const name = (status.Self?.DNSName || `${status.Self?.HostName ?? ""}.${suffix}`)
    .toLowerCase().replace(/\.$/, "");
  if (!name.endsWith(`.${suffix}`) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(name)) return;
  return parseHubRoute(`https://${name}:${port}`).origin;
}

export async function discoverMeshOrigin(): Promise<string | undefined> {
  try {
    const { stdout } = await run("tailscale", ["status", "--json"], { timeout: 1500, maxBuffer: 2 ** 20 });
    return meshOriginFromStatus(stdout);
  } catch {
    return undefined;
  }
}
