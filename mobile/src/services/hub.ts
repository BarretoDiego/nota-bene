import { requireOptionalNativeModule } from "expo";
import { HubHttpError, type HubRequest } from "../../../server/src/pairing-client";
import { parseHubRoute, validateFingerprint } from "../../../server/src/pairing-routes";

interface NativeHub {
  request(url: string, method: string, headers: Record<string, string>, body: string | null,
    fingerprint: string | null): Promise<{ status: number; body: string }>;
}

const nativeHub = requireOptionalNativeModule<NativeHub>("CadernoTLS");

export function mobileHub(rawUrl: string, fingerprint?: string, token?: string) {
  const route = parseHubRoute(rawUrl);
  const pin = route.requiresFingerprint ? fingerprint : undefined;
  validateFingerprint(route.requiresFingerprint, pin);

  const send = async (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) => {
    if (!nativeHub) throw new Error("Instale uma build do Caderno para conectar ao Hub. A demonstração funciona no Expo Go.");
    const response = await nativeHub.request(route.origin + path, method, {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    }, body === undefined ? null : JSON.stringify(body), pin ?? null);
    if (response.status < 200 || response.status >= 300) {
      let message = `HTTP ${response.status}`;
      try { message = JSON.parse(response.body).message ?? message; } catch { /* generic response */ }
      throw new HubHttpError(response.status, message);
    }
    return response.body;
  };

  const request: HubRequest = async (path, options = {}) =>
    JSON.parse(await send(path, options.method, options.headers, options.body));

  return {
    request,
    waitForEvent: () => send("/v1/events?wait=1"),
  };
}
