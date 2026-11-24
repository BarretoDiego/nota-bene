import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCadernoApp } from "./app.js";
import { loadConfig } from "./config.js";
import { discoverMeshOrigin } from "./mesh.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultWebDist = resolve(__dirname, "../../web/dist");

async function main(): Promise<void> {
  const webDistDir =
    process.env.CADERNO_WEB_DIST_DIR ?? (existsSync(defaultWebDist) ? defaultWebDist : undefined);

  const config = loadConfig({ webDistDir });
  if (!config.publicUrls.length) {
    const meshOrigin = await discoverMeshOrigin();
    if (meshOrigin) config.publicUrls = [meshOrigin];
  }
  const ctx = await createCadernoApp(config);

  await ctx.app.listen({
    host: ctx.config.host,
    port: ctx.config.port,
  });

  console.log(
    `[Caderno Hub v${ctx.config.version}] Escutando em http://${ctx.config.host}:${ctx.config.port}`,
  );
  console.log(`[Caderno Hub] Vault Markdown: ${ctx.config.vaultDir}`);
  console.log(`[Caderno Hub] SQLite WAL+FTS5: ${ctx.config.dbPath}`);
  console.log(
    `[Caderno Hub] Ollama (${ctx.config.ollama.enabled ? "ativo" : "desativado"}): ${ctx.config.ollama.url}`,
  );

  const shutdown = async (signal: string) => {
    console.log(`[Caderno Hub] Recebido ${signal}, encerrando com segurança...`);
    await ctx.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[Caderno Hub] Falha ao iniciar:", err);
  process.exit(1);
});
