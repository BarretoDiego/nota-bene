import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseHubRoute, validateFingerprint } from "./pairing-routes.js";
import { dirname } from "node:path";
import type { DeviceRole } from "./types.js";

/**
 * Implementação exata do Protocolo de Pareamento v2 da Suite (Padrão Dita).
 *
 * Vetor de teste obrigatório (docs/pairing-protocol.md):
 *   secret = "00112233445566778899aabbccddeeff"
 *   nonce  = "0123456789abcdef"
 *   code   = "625877"
 */
export const PAIRING_TEST_VECTOR = {
  secret: "00112233445566778899aabbccddeeff",
  nonce: "0123456789abcdef",
  expectedCode: "625877",
} as const;

export const SECRET_HEX_RE = /^[0-9a-f]{32}$/i;
export const NONCE_HEX_RE = /^[0-9a-f]{16}$/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const SECRET_TTL_MS = 10 * 60_000;
export const REQUEST_TTL_MS = 2 * 60_000;
export const MAX_CLAIMS_PER_SECRET = 5;
export const TOKEN_REDELIVERY_MS = 60_000;
export const DEFAULT_CLAIM_RATE_LIMIT = 10;
export const DEFAULT_POLL_RATE_LIMIT = 90;

export type ClaimStatus = "pending" | "approved" | "denied" | "expired";

export interface PairedUserInfo {
  id?: string;
  username?: string;
  displayName?: string;
  scopes?: string[];
}

export interface PairedDevice {
  id: string;
  name: string;
  platform?: string;
  role: DeviceRole;
  user?: PairedUserInfo;
  createdAt: string;
  lastSeenAt?: string;
}

interface StoredDevice extends PairedDevice {
  tokenHash: string;
}

interface ActiveSecret {
  hash: string;
  expiresAt: number;
  claims: number;
  used: boolean;
}

interface ClaimRecord {
  id: string;
  secretHash: string;
  device: string;
  platform?: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  status: ClaimStatus;
  token?: string;
  deviceId?: string;
  role?: DeviceRole;
  user?: PairedUserInfo;
  deliveredAt?: number;
}

export class PairingError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "PairingError";
    this.code = code;
    this.status = status;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function generatePairSecret(): string {
  return randomBytes(16).toString("hex");
}

export function generateNonce(): string {
  return randomBytes(8).toString("hex");
}

export function generateDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function computeVerificationCode(secretHex: string, nonce: string): string {
  if (!SECRET_HEX_RE.test(secretHex)) {
    throw new Error("Invalid pair secret: expected 32 hex chars");
  }
  const key = Buffer.from(secretHex, "hex");
  const digest = createHmac("sha256", key).update(nonce, "utf8").digest();
  const num = digest.readUInt32BE(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function formatVerificationCode(code: string): string {
  return /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function buildPairingUri(params: {
  scheme?: string;
  name: string;
  pair: string;
  urls: string[];
  fp?: string;
}): string {
  const scheme = (params.scheme ?? "caderno").toLowerCase();
  if (!SECRET_HEX_RE.test(params.pair)) {
    throw new Error("Invalid 32-hex pair secret");
  }
  if (!params.urls.length) throw new Error("Pairing v2 requires at least one HTTPS URL");
  const routes = params.urls.map((url) => parseHubRoute(url));
  const fp = params.fp?.trim().toLowerCase() || undefined;
  validateFingerprint(routes.some((route) => route.requiresFingerprint), fp);

  const qs = new URLSearchParams();
  qs.set("v", "2");
  qs.set("name", params.name.trim() || "Caderno Hub");
  qs.set("pair", params.pair.toLowerCase());
  for (const route of routes) {
    qs.append("url", route.origin);
  }
  if (fp) {
    qs.set("fp", fp);
  }
  return `${scheme}://pair?${qs.toString()}`;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

export function extractClientIp(remoteAddress: string | undefined, xffHeader: string | string[] | undefined): string {
  const remote = remoteAddress || "127.0.0.1";
  const xff = Array.isArray(xffHeader) ? xffHeader[xffHeader.length - 1] : xffHeader;
  if (isLoopbackAddress(remote) && typeof xff === "string" && xff.trim()) {
    const hops = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return remote;
}

export class SlidingWindowRateLimiter {
  readonly #hits = new Map<string, number[]>();
  readonly max: number;
  readonly windowMs: number;
  readonly #now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.#now = now;
  }

  allow(key: string): boolean {
    const t = this.#now();
    const list = (this.#hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.max) {
      this.#hits.set(key, list);
      return false;
    }
    list.push(t);
    this.#hits.set(key, list);
    return true;
  }
}

function cleanText(raw: unknown, fallback: string, maxLen: number): string {
  const s = typeof raw === "string" ? raw : "";
  const cleaned = s.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, maxLen);
  return cleaned || fallback;
}

export class PairingV2Service {
  readonly #file?: string;
  readonly #now: () => number;
  readonly #secretTtlMs: number;
  readonly #requestTtlMs: number;
  readonly #maxClaims: number;
  readonly #redeliveryMs: number;
  #secret: ActiveSecret | null = null;
  readonly #requests = new Map<string, ClaimRecord>();
  #devices: StoredDevice[] = [];

  constructor(opts: {
    devicesFile?: string;
    now?: () => number;
    secretTtlMs?: number;
    requestTtlMs?: number;
    maxClaimsPerSecret?: number;
    tokenRedeliveryMs?: number;
  } = {}) {
    this.#file = opts.devicesFile;
    this.#now = opts.now ?? Date.now;
    this.#secretTtlMs = opts.secretTtlMs ?? SECRET_TTL_MS;
    this.#requestTtlMs = opts.requestTtlMs ?? REQUEST_TTL_MS;
    this.#maxClaims = opts.maxClaimsPerSecret ?? MAX_CLAIMS_PER_SECRET;
    this.#redeliveryMs = opts.tokenRedeliveryMs ?? TOKEN_REDELIVERY_MS;
    this.loadDevices();
  }

  private loadDevices(): void {
    if (!this.#file) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8")) as { devices?: StoredDevice[] };
      this.#devices = (parsed.devices ?? []).filter(
        (d) =>
          d &&
          typeof d.id === "string" &&
          typeof d.tokenHash === "string" &&
          (d.role === "owner" || d.role === "friend"),
      );
    } catch {
      this.#devices = [];
    }
  }

  private saveDevices(): void {
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ devices: this.#devices }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#file);
    chmodSync(this.#file, 0o600);
  }

  private sweepExpired(): void {
    const now = this.#now();
    for (const [id, rec] of this.#requests) {
      if (rec.status === "pending" && now >= rec.expiresAt) {
        rec.status = "expired";
      }
      if (
        rec.status === "approved" &&
        rec.token &&
        rec.deliveredAt !== undefined &&
        now - rec.deliveredAt > this.#redeliveryMs
      ) {
        rec.token = undefined;
      }
      if (now - rec.createdAt > 15 * 60_000) {
        this.#requests.delete(id);
      }
    }
  }

  createSecret(): { secret: string; expiresAt: string; expiresInSec: number } {
    this.sweepExpired();
    const secret = generatePairSecret();
    const now = this.#now();
    for (const r of this.#requests.values()) {
      if (r.status === "pending") r.status = "expired";
    }
    this.#secret = {
      hash: sha256Hex(secret),
      expiresAt: now + this.#secretTtlMs,
      claims: 0,
      used: false,
    };
    return {
      secret,
      expiresAt: new Date(this.#secret.expiresAt).toISOString(),
      expiresInSec: Math.round(this.#secretTtlMs / 1000),
    };
  }

  claim(input: {
    secret: string;
    device?: string;
    platform?: string;
    nonce: string;
  }): { requestId: string; code: string; expiresInSec: number } {
    this.sweepExpired();
    const now = this.#now();

    if (!input.secret || !SECRET_HEX_RE.test(input.secret)) {
      throw new PairingError("invalid_secret", "Segredo de pareamento inválido", 400);
    }
    if (!input.nonce || !NONCE_HEX_RE.test(input.nonce)) {
      throw new PairingError("invalid_nonce", "Nonce inválido (esperado 16 caracteres hex)", 400);
    }
    if (!this.#secret) {
      throw new PairingError("no_active_secret", "Nenhum pareamento ativo no servidor", 403);
    }
    if (this.#secret.used) {
      throw new PairingError("secret_used", "Este QR Code já foi utilizado", 410);
    }
    if (now >= this.#secret.expiresAt) {
      throw new PairingError("secret_expired", "Este QR Code expirou", 410);
    }
    const candidateHash = sha256Hex(input.secret.toLowerCase());
    if (!constantTimeEquals(candidateHash, this.#secret.hash)) {
      throw new PairingError("secret_mismatch", "Segredo de pareamento incorreto", 403);
    }
    if (this.#secret.claims >= this.#maxClaims) {
      throw new PairingError("too_many_claims", "Limite de tentativas para este QR excedido", 429);
    }

    this.#secret.claims += 1;
    const requestId = randomBytes(16).toString("hex");
    const code = computeVerificationCode(input.secret.toLowerCase(), input.nonce);

    this.#requests.set(requestId, {
      id: requestId,
      secretHash: candidateHash,
      device: cleanText(input.device, "Dispositivo desconhecido", 64),
      platform: input.platform ? cleanText(input.platform, "", 32) || undefined : undefined,
      code,
      createdAt: now,
      expiresAt: now + this.#requestTtlMs,
      status: "pending",
    });

    return {
      requestId,
      code,
      expiresInSec: Math.round(this.#requestTtlMs / 1000),
    };
  }

  listPendingClaims(): Array<{
    requestId: string;
    device: string;
    platform?: string;
    code: string;
    formattedCode: string;
    createdAt: string;
    expiresAt: string;
  }> {
    this.sweepExpired();
    return [...this.#requests.values()]
      .filter((r) => r.status === "pending")
      .map((r) => ({
        requestId: r.id,
        device: r.device,
        platform: r.platform,
        code: r.code,
        formattedCode: formatVerificationCode(r.code),
        createdAt: new Date(r.createdAt).toISOString(),
        expiresAt: new Date(r.expiresAt).toISOString(),
      }));
  }

  approveClaim(
    requestId: string,
    opts: { role?: DeviceRole; user?: PairedUserInfo } = {},
  ): PairedDevice {
    this.sweepExpired();
    const rec = this.#requests.get(requestId);
    if (!rec) {
      throw new PairingError("not_found", "Solicitação de pareamento não encontrada", 404);
    }
    if (rec.status !== "pending") {
      throw new PairingError("not_pending", `Solicitação em estado ${rec.status}`, 409);
    }

    const token = generateDeviceToken();
    const role: DeviceRole = opts.role === "friend" ? "friend" : "owner";
    const deviceId = `dev_${randomBytes(8).toString("hex")}`;
    const createdAt = new Date(this.#now()).toISOString();

    const stored: StoredDevice = {
      id: deviceId,
      name: rec.device,
      platform: rec.platform,
      role,
      user: opts.user,
      createdAt,
      tokenHash: sha256Hex(token),
    };
    this.#devices.push(stored);
    this.saveDevices();

    rec.status = "approved";
    rec.token = token;
    rec.deviceId = deviceId;
    rec.role = role;
    rec.user = opts.user;

    // Aprovação única invalida o segredo e nega demais claims pendentes
    if (this.#secret && constantTimeEquals(this.#secret.hash, rec.secretHash)) {
      this.#secret.used = true;
    }
    for (const other of this.#requests.values()) {
      if (other.id !== rec.id && other.status === "pending") {
        other.status = "denied";
      }
    }

    return this.toPublicDevice(stored);
  }

  denyClaim(requestId: string): void {
    this.sweepExpired();
    const rec = this.#requests.get(requestId);
    if (!rec) {
      throw new PairingError("not_found", "Solicitação de pareamento não encontrada", 404);
    }
    if (rec.status === "pending") {
      rec.status = "denied";
    }
  }

  pollClaim(
    requestId: string,
    pairSecretHeader: string | undefined,
  ): {
    status: ClaimStatus;
    token?: string;
    deviceId?: string;
    role?: DeviceRole;
    user?: PairedUserInfo;
  } {
    this.sweepExpired();
    const rec = this.#requests.get(requestId);
    if (!rec) {
      throw new PairingError("not_found", "Solicitação não encontrada", 404);
    }
    if (!pairSecretHeader || !SECRET_HEX_RE.test(pairSecretHeader)) {
      throw new PairingError("unauthorized", "Header X-Pair-Secret ausente ou inválido", 401);
    }
    const hash = sha256Hex(pairSecretHeader.toLowerCase());
    if (!constantTimeEquals(hash, rec.secretHash)) {
      throw new PairingError("forbidden", "Segredo não corresponde à solicitação", 403);
    }

    if (rec.status === "approved") {
      if (rec.deliveredAt === undefined) {
        rec.deliveredAt = this.#now();
      }
      return {
        status: "approved",
        ...(rec.token ? { token: rec.token } : {}),
        deviceId: rec.deviceId,
        role: rec.role,
        user: rec.user,
      };
    }

    return { status: rec.status };
  }

  ackClaim(requestId: string, pairSecretHeader: string | undefined): void {
    this.sweepExpired();
    const rec = this.#requests.get(requestId);
    if (!rec) {
      throw new PairingError("not_found", "Solicitação não encontrada", 404);
    }
    if (!pairSecretHeader || !SECRET_HEX_RE.test(pairSecretHeader)) {
      throw new PairingError("unauthorized", "Header X-Pair-Secret ausente ou inválido", 401);
    }
    const hash = sha256Hex(pairSecretHeader.toLowerCase());
    if (!constantTimeEquals(hash, rec.secretHash)) {
      throw new PairingError("forbidden", "Segredo não corresponde à solicitação", 403);
    }
    rec.token = undefined;
  }

  verifyBearerToken(token: string | undefined): PairedDevice | null {
    if (!token || token.length < 32) return null;
    const hash = sha256Hex(token);
    const match = this.#devices.find((d) => constantTimeEquals(d.tokenHash, hash));
    if (!match) return null;
    match.lastSeenAt = new Date(this.#now()).toISOString();
    return this.toPublicDevice(match);
  }

  /** Cria dispositivo diretamente (útil para testes e bootstrap local em 127.0.0.1). */
  issueDeviceDirect(opts: {
    name: string;
    platform?: string;
    role?: DeviceRole;
    user?: PairedUserInfo;
  }): { device: PairedDevice; token: string } {
    const token = generateDeviceToken();
    const stored: StoredDevice = {
      id: `dev_${randomBytes(8).toString("hex")}`,
      name: cleanText(opts.name, "Local Device", 64),
      platform: opts.platform,
      role: opts.role === "friend" ? "friend" : "owner",
      user: opts.user,
      createdAt: new Date(this.#now()).toISOString(),
      tokenHash: sha256Hex(token),
    };
    this.#devices.push(stored);
    this.saveDevices();
    return { device: this.toPublicDevice(stored), token };
  }

  listDevices(): PairedDevice[] {
    return this.#devices.map((d) => this.toPublicDevice(d));
  }

  revokeDevice(deviceId: string): boolean {
    const before = this.#devices.length;
    this.#devices = this.#devices.filter((d) => d.id !== deviceId);
    if (this.#devices.length !== before) {
      this.saveDevices();
      return true;
    }
    return false;
  }

  private toPublicDevice(d: StoredDevice): PairedDevice {
    return {
      id: d.id,
      name: d.name,
      platform: d.platform,
      role: d.role,
      user: d.user,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
    };
  }
}
