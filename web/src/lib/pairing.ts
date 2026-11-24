import { HubHttpError, type HubRequest } from "../../../server/src/pairing-client";
export { parseInvite as parsePairingUri, parseHubRoute } from "../../../server/src/pairing-routes";

export function webPairRequest(origin: string, fingerprint?: string): HubRequest {
  return async (path, options = {}) => {
    if (fingerprint) {
      throw new Error("O navegador não oferece pinagem por fingerprint. Use o app mobile ou um domínio HTTPS.");
    }
    const response = await fetch(origin + path, {
      method: options.method,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new HubHttpError(response.status, body.message ?? `HTTP ${response.status}`);
    }
    return response.json();
  };
}

const SECRET_HEX_RE = /^[0-9a-f]{32}$/i;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function generateNonceHex(): string {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function computeVerificationCodeWeb(secretHex: string, nonce: string): Promise<string> {
  if (!SECRET_HEX_RE.test(secretHex)) {
    throw new Error("Segredo de pareamento inválido (esperado 32 caracteres hex)");
  }
  const keyBytes = hexToBytes(secretHex);
  const keyBuffer = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msg = new TextEncoder().encode(nonce);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, msg);
  const view = new DataView(sig);
  const num = view.getUint32(0, false) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
