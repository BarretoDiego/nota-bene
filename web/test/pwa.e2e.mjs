import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { chromium } from "playwright";
import { createCadernoApp } from "../../server/dist/app.js";

test("PWA registra o shell, edita offline e sincroniza a alteração em outro navegador via SSE", { timeout: 30_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "caderno-pwa-"));
  const app = await createCadernoApp({
    dataDir,
    webDistDir: fileURLToPath(new URL("../dist/", import.meta.url)),
    ollama: { enabled: false, url: "http://127.0.0.1:11434", embedModel: "", chatModel: "", timeoutMs: 500 },
  });
  let browser;
  try {
    const address = await app.app.listen({ host: "127.0.0.1", port: 0 });
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
    const pageErrors = [];
    const connect = async (viewport) => {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on("pageerror", (error) => pageErrors.push(error));
      await page.goto(address);
      assert.match(await page.title(), /Caderno/);
      await page.getByRole("button", { name: /Conectar ao Hub Local/ }).click();
      await page.getByPlaceholder(/Criar uma nota rápida/).waitFor();
      return { context, page };
    };

    const first = await connect({ width: 1366, height: 900 });
    const second = await connect({ width: 430, height: 932 });
    await second.page.getByRole("button", { name: "Abrir navegação" }).click();
    await second.page.getByRole("button", { name: /Tarefas \/ Hoje/ }).click();
    await second.page.getByRole("heading", { name: /Hoje \(/ }).waitFor();
    await second.page.getByRole("button", { name: "Abrir navegação" }).click();
    await second.page.getByRole("button", { name: /Notas Rápidas/ }).click();
    const capture = first.page.getByPlaceholder(/Criar uma nota rápida/);
    await capture.fill("Caderno entre dispositivos #sync");
    await first.page.getByRole("button", { name: /Salvar na Caixa de Entrada/ }).click();
    const noteInFirstPage = first.page.getByRole("heading", { name: "Caderno entre dispositivos" });
    await noteInFirstPage.waitFor();
    await second.page.getByRole("heading", { name: "Caderno entre dispositivos" }).waitFor({ timeout: 5000 });

    await first.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
      }
    });
    await first.context.setOffline(true);
    await first.page.reload();
    await noteInFirstPage.click().catch(async (error) => {
      const state = await first.page.evaluate(async () => ({
        heading: document.querySelector("h1")?.textContent,
        storage: Object.keys(localStorage),
        cache: (await (await caches.open("caderno-pwa-v2")).keys()).map((request) => new URL(request.url).pathname),
        content: document.body.innerText.slice(0, 250),
      }));
      throw new Error(`${String(error)}; page state ${JSON.stringify(state)}; errors ${pageErrors.map(String).join(",")}`);
    });
    const body = first.page.locator(".editor-textarea");
    await body.fill("Este texto foi editado offline #sync");
    await first.page.reload();
    await noteInFirstPage.click();
    assert.equal(await body.inputValue(), "Este texto foi editado offline #sync");

    await first.context.setOffline(false);
    await second.page.getByText("Este texto foi editado offline #sync", { exact: true }).waitFor({ timeout: 5000 });
    assert.deepEqual(pageErrors.map(String), []);
  } finally {
    await browser?.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("VITE_DEMO_MODE=1 abre a demonstração offline sem chamar a API do Hub", { timeout: 30_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "caderno-pwa-demo-"));
  let app;
  let browser;
  try {
    const webDistDir = join(dataDir, "web");
    await promisify(execFile)("npm", ["exec", "--", "vite", "build", "--outDir", webDistDir], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, VITE_DEMO_MODE: "1" },
    });
    app = await createCadernoApp({
      dataDir,
      webDistDir,
      ollama: { enabled: false, url: "http://127.0.0.1:11434", embedModel: "", chatModel: "", timeoutMs: 500 },
    });
    const address = await app.app.listen({ host: "127.0.0.1", port: 0 });
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
    const context = await browser.newContext({ serviceWorkers: "block" });
    const calls = [];
    await context.route("**/v1/**", (route) => {
      calls.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(address);
    await page.getByRole("heading", { name: "Bem-vindo ao Caderno" }).waitFor();
    const capture = page.getByPlaceholder(/Criar uma nota rápida/);
    await context.setOffline(true);
    await capture.fill("Registro da demonstração #offline");
    await page.getByRole("button", { name: /Salvar na Caixa de Entrada/ }).click();
    await page.getByRole("heading", { name: "Registro da demonstração" }).waitFor();
    assert.deepEqual(calls, []);
  } finally {
    await browser?.close();
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
