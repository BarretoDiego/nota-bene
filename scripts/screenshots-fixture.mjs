import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCadernoApp } from "../server/dist/app.js";

const dataDir = await mkdtemp(join(tmpdir(), "caderno-screenshots-"));
const app = await createCadernoApp({
  dataDir,
  webDistDir: fileURLToPath(new URL("../web/dist/", import.meta.url)),
  publicUrls: [],
  ollama: { enabled: false, url: "", embedModel: "", chatModel: "", timeoutMs: 500 },
});
const actor = { deviceId: "fixture", deviceName: "Demonstração", role: "owner" };
const notebook = app.store.createNotebook({ name: "Horta comunitária", color: "emerald" });

function dueIn(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

try {
  app.store.createNote(actor, {
    title: "Guia de irrigação", notebookId: notebook.id, color: "sky",
    body: "Regue as mudas pela manhã. Confira a umidade do solo antes de adicionar água.\n\n#irrigacao",
  });
  app.store.createNote(actor, {
    title: "Caderno de observações", notebookId: notebook.id, color: "rose",
    body: "As mudas de manjericão ganharam novas folhas. Consulte o [[Plano da horta]] antes do próximo mutirão.\n\n#plantio",
  });
  app.store.createNote(actor, {
    title: "Lista de materiais", color: "amber",
    body: `- [ ] Comprar etiquetas @${dueIn(2)}\n- [ ] Separar vasos pequenos\n- [x] Contar as ferramentas\n\n#mutirao`,
  });
  app.store.createNote(actor, {
    title: "Plano da horta", notebookId: notebook.id, pinned: true, color: "emerald",
    body: [
      "## Canteiro de ervas",
      "",
      "Reserve a área mais ensolarada para o manjericão e a cebolinha.",
      "Consulte o [[Guia de irrigação]] para definir as rondas de rega.",
      "",
      `- [ ] Regar as mudas @${dueIn(0)}`,
      `- [ ] Fotografar o canteiro @${dueIn(3)}`,
      "- [x] Separar as sementes",
      "",
      "#plantio #irrigacao",
    ].join("\n"),
  });
  const address = await app.app.listen({ host: "127.0.0.1", port: 0 });
  console.log(address);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
