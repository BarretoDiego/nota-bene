import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createCadernoApp } from "../src/app.js";
import type { CadernoConfig } from "../src/config.js";
import { PairingV2Service } from "../src/pairing.js";

function tempDirectory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "caderno-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t: TestContext, overrides: Partial<CadernoConfig> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "caderno-contract-"));
  let ctx: Awaited<ReturnType<typeof createCadernoApp>> | undefined;
  t.after(async () => {
    await ctx?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  ctx = await createCadernoApp({
    dataDir,
    ollama: { enabled: false, url: "http://127.0.0.1", timeoutMs: 100, embedModel: "fixture", chatModel: "fixture" },
    ...overrides,
  });
  const { token } = ctx.pairing.issueDeviceDirect({ name: "Teste" });
  return { ...ctx, headers: { authorization: `Bearer ${token}` } };
}

const nonce = "0123456789abcdef";

test("o prazo do claim termina antes do prazo do convite", () => {
  let now = 0;
  const pairing = new PairingV2Service({ now: () => now });
  const { secret } = pairing.createSecret();
  const first = pairing.claim({ secret, nonce });
  now = 119_999;
  assert.deepEqual(pairing.pollClaim(first.requestId, secret), { status: "pending" });
  now += 1;
  assert.deepEqual(pairing.pollClaim(first.requestId, secret), { status: "expired" });
  assert.throws(() => pairing.approveClaim(first.requestId), { code: "not_pending" });
  now = 599_999;
  assert.equal(pairing.claim({ secret, nonce }).expiresInSec, 120);
  now += 1;
  assert.throws(() => pairing.claim({ secret, nonce }), { code: "secret_expired" });
});

test("a reentrega expira e a revogação individual sobrevive à reabertura", (t) => {
  let now = 0;
  const devicesFile = join(tempDirectory(t), "devices.json");
  const pairing = new PairingV2Service({ devicesFile, now: () => now });
  const { secret } = pairing.createSecret();
  const winner = pairing.claim({ secret, nonce });
  const other = pairing.claim({ secret, nonce });
  const device = pairing.approveClaim(winner.requestId);
  assert.deepEqual(pairing.pollClaim(other.requestId, secret), { status: "denied" });
  assert.throws(() => pairing.claim({ secret, nonce }), { code: "secret_used" });

  const { token } = pairing.pollClaim(winner.requestId, secret);
  assert.ok(token);
  const secondary = pairing.issueDeviceDirect({ name: "Outro" });
  assert.notEqual(token, secondary.token);
  const disk = readFileSync(devicesFile, "utf8");
  assert.ok(!disk.includes(token) && !disk.includes(secondary.token));
  assert.equal(JSON.parse(disk).devices.find((row: { id: string }) => row.id === device.id).tokenHash,
    createHash("sha256").update(token).digest("hex"));

  now = 59_999;
  assert.equal(pairing.pollClaim(winner.requestId, secret).token, token);
  now = 60_001;
  assert.equal(pairing.pollClaim(winner.requestId, secret).token, undefined);
  const reopened = new PairingV2Service({ devicesFile });
  assert.equal(reopened.verifyBearerToken(token)?.id, device.id);
  assert.equal(reopened.revokeDevice(device.id), true);
  const afterRevocation = new PairingV2Service({ devicesFile });
  assert.equal(afterRevocation.verifyBearerToken(token), null);
  assert.equal(afterRevocation.verifyBearerToken(secondary.token)?.id, secondary.device.id);
});

async function stalledOllama(t: TestContext): Promise<CadernoConfig["ollama"]> {
  const stalled = createServer(() => {});
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    stalled.closeAllConnections();
    return new Promise<void>((resolve) => stalled.close(() => resolve()));
  });
  const address = stalled.address();
  assert.ok(address && typeof address !== "string");
  return {
    enabled: true, url: `http://127.0.0.1:${address.port}`, timeoutMs: 100,
    embedModel: "fixture", chatModel: "fixture",
  };
}

test("o healthPath descoberto fica disponível quando o Ollama não responde", async (t) => {
  const { app } = await setup(t, { ollama: await stalledOllama(t) });
  const discovered = await app.inject("/.well-known/suite-service.json");
  assert.equal(discovered.statusCode, 200);
  const manifest = discovered.json();
  assert.equal(manifest.pairing.version, 2);
  const health = await app.inject(manifest.healthPath);
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);
  assert.equal(health.json().ollamaAvailable, false);
  assert.equal(health.json().version, manifest.version);
});

test("timeouts nos embeddings preservam resultados FTS", async (t) => {
  const { app, headers } = await setup(t, { ollama: await stalledOllama(t) });
  const created = await app.inject({ method: "POST", url: "/v1/notes", headers, payload: { title: "Almanaque", body: "Calendario local" } });
  assert.equal(created.statusCode, 201);
  const search = await app.inject({ url: "/v1/search?q=calendario&mode=hybrid", headers });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().semanticStatus, "unavailable");
  assert.equal(search.json().fallback, true);
  assert.deepEqual(search.json().hits.map((hit: { note: { id: string } }) => hit.note.id), [created.json().note.id]);
});

test("a edição substitui o arquivo e os termos FTS, e a remoção limpa ambos", async (t) => {
  const { app, config, headers } = await setup(t);
  const created = await app.inject({ method: "POST", url: "/v1/notes", headers, payload: { title: "Rascunho", body: "girassol" } });
  assert.equal(created.statusCode, 201);
  const { note } = created.json();
  const edited = await app.inject({ method: "PUT", url: `/v1/notes/${note.id}`, headers, payload: { title: "Final", body: "hortensia" } });
  assert.equal(edited.statusCode, 200);
  const next = edited.json().note;
  assert.notEqual(next.filePath, note.filePath);
  assert.ok(!existsSync(join(config.vaultDir, note.filePath)));
  assert.match(readFileSync(join(config.vaultDir, next.filePath), "utf8"), /hortensia/);

  async function matches(term: string) {
    const response = await app.inject({ url: `/v1/search?q=${term}&mode=fts`, headers });
    assert.equal(response.statusCode, 200);
    return response.json().hits.map((hit: { note: { id: string } }) => hit.note.id);
  }
  assert.deepEqual(await matches("girassol"), []);
  assert.deepEqual(await matches("hortensia"), [note.id]);
  const removed = await app.inject({ method: "DELETE", url: `/v1/notes/${note.id}`, headers });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(await matches("hortensia"), []);
  assert.ok(!existsSync(join(config.vaultDir, next.filePath)));
});

test("anexos aceitam o limite exato e exigem autorização na leitura", async (t) => {
  const { app, headers } = await setup(t, { maxAttachmentBytes: 4 });
  const created = await app.inject({ method: "POST", url: "/v1/notes", headers, payload: { title: "Anexo" } });
  assert.equal(created.statusCode, 201);
  const url = `/v1/notes/${created.json().note.id}/attachments`;
  const upload = (data: string) => app.inject({ method: "POST", url, headers, payload: {
    filename: "ensaio.txt", dataBase64: Buffer.from(data).toString("base64"),
  } });
  assert.equal((await upload("12345")).statusCode, 413);
  const result = await upload("1234");
  assert.equal(result.statusCode, 201);
  const download = `/v1/attachments/${result.json().attachment.id}`;
  assert.equal((await app.inject(download)).statusCode, 401);
  const response = await app.inject({ url: download, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, "1234");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
});

test("captura rejeita texto e metadados de tipos inválidos sem criar notas", async (t) => {
  const { app, headers } = await setup(t);
  for (const payload of [
    { text: 7 }, { transcript: [] }, { text: "Teste", title: 7 },
    { text: "Teste", tags: [7] }, { text: "Teste", notebookId: {} },
    { text: "Teste", autoExtractTasks: "false" },
  ]) {
    const response = await app.inject({ method: "POST", url: "/v1/capture/voice", headers, payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json().error, "invalid_input");
  }
  const list = await app.inject({ url: "/v1/notes", headers });
  assert.deepEqual(list.json().notes, []);
});

test("sync delta rejeita cursores fracionários e limites fora da página permitida", async (t) => {
  const { app, headers } = await setup(t);
  for (const query of ["since=-1", "since=0.5", "since=9007199254740992", "limit=0", "limit=501"]) {
    const response = await app.inject({ url: `/v1/sync/changes?${query}`, headers });
    assert.equal(response.statusCode, 400, query);
    assert.equal(response.json().error, "invalid_cursor");
  }
  assert.equal((await app.inject({ url: "/v1/sync/changes?since=0&limit=500", headers })).statusCode, 200);
});

test("reindexar o vault reconstrói notas e FTS sem duplicar o mesmo Markdown", async (t) => {
  const { app, config, headers, store } = await setup(t);
  const noteId = "nota-recuperada";
  const title = "Ficha de pesquisa";
  const relativePath = store.vault.computeRelativePath("caixa-de-entrada", title, noteId);
  const absolutePath = join(config.vaultDir, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, [
    "---", `id: "${noteId}"`, `title: "${title}"`, 'notebook: "caixa-de-entrada"', "---",
    "", "Registro preservado no Markdown: lavanda.", "",
  ].join("\n"));
  const reindex = () => app.inject({ method: "POST", url: "/v1/admin/reindex", headers });
  const first = await reindex();
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { ok: true, imported: 1, updated: 0 });
  const search = await app.inject({ url: "/v1/search?q=lavanda&mode=fts", headers });
  assert.deepEqual(search.json().hits.map((hit: { note: { id: string } }) => hit.note.id), [noteId]);
  assert.deepEqual((await reindex()).json(), { ok: true, imported: 0, updated: 0 });
});
