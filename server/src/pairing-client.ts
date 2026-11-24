import type { parseInvite } from "./pairing-routes.js";

export interface PairSession {
  serverUrl: string;
  serverName: string;
  deviceId: string;
  token: string;
  role: "owner" | "friend";
  fingerprint?: string;
}

export type HubRequest = <T>(path: string, options?: {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}) => Promise<T>;

export class HubHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function pairDevice(options: {
  invite: ReturnType<typeof parseInvite>;
  device: string;
  platform: string;
  nonce: string;
  expectedCode: string;
  connect: (origin: string, fingerprint?: string) => HubRequest;
  onCode: (code: string) => void;
  persist: (session: PairSession) => void | Promise<void>;
  signal: AbortSignal;
}): Promise<void> {
  const { invite, device, platform, nonce, expectedCode, connect, onCode, persist, signal } = options;
  const body = { secret: invite.pair, device, platform, nonce };
  let lastError: unknown;
  for (const route of invite.routes) {
    if (signal.aborted) throw new Error("Pareamento cancelado.");
    const fingerprint = route.requiresFingerprint ? invite.fp : undefined;
    const request = connect(route.origin, fingerprint);
    let claim: { requestId: string; code: string; expiresInSec: number };
    try {
      claim = await request("/v1/pair/claim", { method: "POST", body });
    } catch (error) {
      if (error instanceof HubHttpError && error.status < 500 && error.status !== 404) throw error;
      lastError = error;
      continue;
    }
    if (signal.aborted) throw new Error("Pareamento cancelado.");
    if (claim.code !== expectedCode || !/^[a-f\d]{32}$/.test(claim.requestId)) {
      throw new Error("Código de confirmação divergente. Confira o convite com o servidor.");
    }
    onCode(claim.code);
    const path = `/v1/pair/claim/${claim.requestId}`;
    const headers = { "X-Pair-Secret": invite.pair };
    const deadline = Date.now() + Math.min(120, claim.expiresInSec) * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (signal.aborted) throw new Error("Pareamento cancelado.");
      const poll = await request<{
        status: string; token?: string; deviceId?: string; role?: "owner" | "friend";
      }>(path, { headers }).catch((error: unknown) => {
        if (error instanceof HubHttpError && error.status < 500 && error.status !== 429) throw error;
        return null;
      });
      if (signal.aborted) throw new Error("Pareamento cancelado.");
      if (poll?.status === "denied") throw new Error("Pareamento recusado.");
      if (poll?.status === "expired") break;
      if (poll?.status === "approved" && poll.deviceId && poll.token && /^[a-f\d]{64}$/.test(poll.token) &&
          (poll.role === "owner" || poll.role === "friend")) {
        await persist({ serverUrl: route.origin, serverName: invite.name, token: poll.token,
          deviceId: poll.deviceId, role: poll.role, fingerprint });
        await request(`${path}/ack`, { method: "POST", headers }).catch(() => {});
        return;
      }
    }
    throw new Error("O convite expirou. Gere um novo QR Code.");
  }
  throw lastError ?? new Error("Nenhuma rota do convite está disponível.");
}
