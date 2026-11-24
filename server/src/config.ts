import { resolve } from "node:path";

export interface CadernoConfig {
  host: string;
  port: number;
  serverName: string;
  version: string;
  dataDir: string;
  vaultDir: string;
  attachmentsDir: string;
  dbPath: string;
  devicesFile: string;
  publicUrls: string[];
  lanFingerprint?: string;
  ollama: {
    enabled: boolean;
    url: string;
    embedModel: string;
    chatModel: string;
    timeoutMs: number;
  };
  maxAttachmentBytes: number;
  webDistDir?: string;
}

export function loadConfig(overrides: Partial<CadernoConfig> = {}): CadernoConfig {
  const dataDir = resolve(overrides.dataDir ?? process.env.CADERNO_DATA_DIR ?? "./data");
  const publicUrlsRaw = process.env.CADERNO_PUBLIC_URLS ?? "";
  const parsedUrls = publicUrlsRaw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  const ollamaEnabledEnv = (process.env.OLLAMA_ENABLED ?? "true").toLowerCase();
  const ollamaEnabled = ollamaEnabledEnv !== "false" && ollamaEnabledEnv !== "0";

  const maxAttachmentMb = Number(process.env.CADERNO_MAX_ATTACHMENT_MB ?? "25");

  return {
    host: "127.0.0.1",
    port: overrides.port ?? Number(process.env.CADERNO_PORT ?? "4530"),
    serverName: overrides.serverName ?? process.env.CADERNO_SERVER_NAME ?? "Caderno Hub",
    version: overrides.version ?? "0.1.0",
    dataDir,
    vaultDir: overrides.vaultDir ?? resolve(dataDir, "vault"),
    attachmentsDir: overrides.attachmentsDir ?? resolve(dataDir, "attachments"),
    dbPath: overrides.dbPath ?? resolve(dataDir, "caderno.db"),
    devicesFile: overrides.devicesFile ?? resolve(dataDir, "devices.json"),
    publicUrls: overrides.publicUrls ?? parsedUrls,
    lanFingerprint:
      overrides.lanFingerprint ?? (process.env.CADERNO_LAN_FINGERPRINT?.trim() || undefined),
    ollama: {
      enabled: overrides.ollama?.enabled ?? ollamaEnabled,
      url: (overrides.ollama?.url ?? process.env.OLLAMA_URL ?? "http://127.0.0.1:11434").replace(
        /\/+$/,
        "",
      ),
      embedModel:
        overrides.ollama?.embedModel ?? process.env.OLLAMA_EMBED_MODEL ?? "nomic-embed-text",
      chatModel: overrides.ollama?.chatModel ?? process.env.OLLAMA_CHAT_MODEL ?? "llama3.2:3b",
      timeoutMs: overrides.ollama?.timeoutMs ?? Number(process.env.OLLAMA_TIMEOUT_MS ?? "8000"),
    },
    maxAttachmentBytes:
      overrides.maxAttachmentBytes ?? Math.max(1, maxAttachmentMb) * 1024 * 1024,
    webDistDir: overrides.webDistDir ?? process.env.CADERNO_WEB_DIST_DIR,
  };
}
