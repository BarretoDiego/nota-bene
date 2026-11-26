import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHub } from "./local-hub.mjs";

const dataDir = await mkdtemp(join(tmpdir(), "caderno-screenshots-"));
let app;

function dueIn(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

try {
  app = await startHub(dataDir, fileURLToPath(new URL("../web/dist/", import.meta.url)));
  const bootstrap = await fetch(app.address + "/v1/admin/bootstrap-local", {method: "POST"});
  if (!bootstrap.ok) throw new Error(`Bootstrap failed: ${bootstrap.status}`);
  const { token } = await bootstrap.json();
  async function create(path, body) {
    const response = await fetch(app.address + path, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json();
  }
  const { notebook } = await create("/v1/notebooks", { name: "Horta comunitária", color: "emerald" });
  await create("/v1/notes", {
    title: "Guia de irrigação", notebookId: notebook.id, color: "sky",
    body: "Regue as mudas pela manhã. Confira a umidade do solo antes de adicionar água.\n\n#irrigacao",
  });
  await create("/v1/notes", {
    title: "Caderno de observações", notebookId: notebook.id, color: "rose",
    body: "As mudas de manjericão ganharam novas folhas. Consulte o [[Plano da horta]] antes do próximo mutirão.\n\n#plantio",
  });
  await create("/v1/notes", {
    title: "Lista de materiais", color: "amber",
    body: `- [ ] Comprar etiquetas @${dueIn(2)}\n- [ ] Separar vasos pequenos\n- [x] Contar as ferramentas\n\n#mutirao`,
  });
  await create("/v1/notes", {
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
  console.log(app.address);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await app?.close();
  await rm(dataDir, { recursive: true, force: true });
}
