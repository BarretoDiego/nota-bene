import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCadernoApp } from "../../server/src/app.ts";
import { parseCaptureInput } from "../../server/src/capture.ts";
import { computeVerificationCode } from "../../server/src/pairing.ts";

test("Go reads a legacy SQLite vault and serves the same authorized resources", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nota-bene-go-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const web = join(dir, "web-fixture");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<title>Nota Bene</title>");
  writeFileSync(join(web, "asset.js"), "export {}; ");
  const bin = join(dir, "caderno");
  execFileSync("go", ["build", "-o", bin, "./cmd/caderno"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: "inherit",
  });

  const ollama = { enabled: false, url: "", timeoutMs: 200, embedModel: "", chatModel: "" };
  const legacy = await createCadernoApp({ dataDir: dir, ollama });
  const owner = legacy.pairing.issueDeviceDirect({ name: "Fixture Owner", role: "owner" });
  const friend = legacy.pairing.issueDeviceDirect({ name: "Fixture Friend", role: "friend" });
  const actor = { deviceId: owner.device.id, deviceName: owner.device.name, role: "owner" };
  const hidden = legacy.store.createNote(actor, { title: "Segredo", body: "privado" });
  const shared = legacy.store.createNote(actor, {
    title: "Café",
    body: "Um [[Segredo]] e duas tarefas. #produção\n\n- [ ] Alice\n- [x] Bruno",
    pinned: true,
  });
  const backlink = legacy.store.createNote(actor, { title: "Referência", body: "[[Café]]" });
  const document = legacy.store.addAttachment(actor, shared.id, {
    filename: "anexo.txt",
    mimeType: "text/plain",
    content: Buffer.from("anexo"),
  });
  legacy.store.createShare({
    resourceType: "note", resourceId: shared.id, friendDeviceId: friend.device.id, permission: "read",
  });

  const paths = [
    "/v1/notebooks", "/v1/notes", "/v1/notes?tag=PRODUÇÃO", "/v1/notes?pinned=true",
    `/v1/notes/${shared.id}`, `/v1/notes/${hidden.id}`, `/v1/notes/${backlink.id}`,
    `/v1/attachments/${document.id}`, "/v1/tags", "/v1/tasks?completed=false",
    "/v1/shares", "/v1/sync/changes?since=0&limit=1", "/v1/sync/changes?since=0",
    "/v1/sync/changes?since=1.5", "/v1/search", "/v1/search?q=caf%C3%A9",
    "/v1/search?q=como+fazer+tarefas&mode=fts", "/v1/search?q=privado",
  ];
  const expected = [];
  try {
    for (const [role, token] of Object.entries({ owner: owner.token, friend: friend.token, unauthorized: "" })) {
      for (const path of paths) {
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await legacy.app.inject({ url: path, headers });
        const isJSON = res.headers["content-type"]?.startsWith("application/json");
        expected.push([role, path, headers, res.statusCode, isJSON, isJSON ? res.json() : res.body]);
      }
    }
  } finally {
    await legacy.close();
  }
  const vaultFile = join(dir, "vault", shared.filePath);
  const markdown = readFileSync(vaultFile);
  const withCandidate = async (validate, overrides = {}) => {
    const child = spawn(bin, [], {
      env: { ...process.env, CADERNO_DATA_DIR: dir, CADERNO_PORT: "0", OLLAMA_ENABLED: "false", CADERNO_WEB_DIST_DIR: web, CADERNO_PUBLIC_URLS: "https://synthetic.example:8530", ...overrides },
    });
    const exit = once(child, "exit");
    try {
      const [line] = await Promise.race([
        once(child.stderr, "data"),
        exit.then(([code]) => { throw new Error(`Candidate exited with ${code}`); }),
      ]);
      const baseURL = line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(baseURL, line.toString());
      await validate(baseURL);
    } finally {
      child.kill("SIGTERM");
      await exit;
    }
  };
  await withCandidate(async (baseURL) => {
    for (const [role, path, headers, status, isJSON, body] of expected) {
      const res = await fetch(baseURL + path, { headers });
      const label = `${role} ${path}`;
      assert.equal(res.status, status, label);
      assert.equal(res.headers.get("cache-control"), "no-store", label);
      assert.deepEqual(await (isJSON ? res.json() : res.text()), body, label);
    }
  });
  await withCandidate(async (baseURL) => {
    const res = await fetch(baseURL + "/v1/notes", { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).notes.length, 3);
  });
  assert.deepEqual(readFileSync(vaultFile), markdown);
  const authorized = async (origin, path, method = "GET", data, device = owner) => {
    const res = await fetch(origin + path, {
      method,
      headers: { Authorization: `Bearer ${device.token}`, "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: res.status, body: await res.json() };
  };
  const pending = {
    mutations: [{
      id: "pending-file", op: "upsert", noteId: "pending-note", baseVersion: 0,
      notebookId: "nb_projects", title: "Recuperação de arquivo", body: "Reabertura",
    }],
  };
  let written;
  const eventStream = (origin, device) => fetch(origin + "/v1/events?wait=1", {
    headers: { Authorization: `Bearer ${device.token}` }, signal: AbortSignal.timeout(5000),
  });
  const validateEvent = async (stream, type, isFriend) => {
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const event = await stream.text();
    assert.match(event, new RegExp(`event: ${type}\n`));
    const data = JSON.parse(event.match(/data: (.+)/)[1]);
    if (isFriend) {
      assert.deepEqual(Object.keys(data).sort(), ["timestamp", "type"]);
      assert.doesNotMatch(event, /^id:/m);
    }
    return data;
  };
  await withCandidate(async (origin) => {
    const captureText = "Sobre Segredo. Lembrar de revisar amanhã; enviar relatório #equipe. Tag projeto.";
    const capture = parseCaptureInput({ text: captureText, mode: "voice",
      existingTitles: [hidden, shared, backlink].map(({ id, title, slug }) => ({ id, title, slug })),
    });
    const watchingCapture = await eventStream(origin, owner);
    const captured = await authorized(origin, "/v1/capture/voice", "POST", { text: captureText });
    assert.equal(captured.status, 201);
    assert.equal(captured.body.note.source, "dita-voice");
    assert.equal(captured.body.note.title, capture.title);
    assert.equal(captured.body.note.body, capture.body);
    assert.deepEqual(captured.body.extracted, { tags: capture.tags, linkedTitles: capture.linkedTitles, tasksCount: capture.extractedTasksCount });
    const captureEvent = await validateEvent(watchingCapture, "capture.created", false);
    assert.equal(captureEvent.noteId, captured.body.note.id);

    const newNotebook = (await authorized(origin, "/v1/notebooks", "POST", { name: "Reuniões" })).body.notebook;
    assert.equal(newNotebook.slug, "reunioes");
    const patch = {
      id: "migration-fixture", title: "Versão Go",
      body: "- [ ] Teste !alta @2030-09-11\n#verificação [[Café]]", notebookId: newNotebook.id,
    };
    const created = await authorized(origin, "/v1/notes", "POST", patch);
    assert.equal(created.status, 201);
    written = created.body.note;
    assert.equal(written.tasks[0].dueDate, "2030-09-11");
    assert.equal(written.tasks[0].priority, "high");
    assert.equal(written.links[0].targetNoteId, shared.id);

    const denied = await authorized(origin, `/v1/notes/${written.id}`, "PUT", { title: "Negado" }, friend);
    assert.equal(denied.status, 403);
    const watchingShare = await eventStream(origin, friend);
    const granted = await authorized(origin, "/v1/shares", "POST", {
      resourceType: "note", resourceId: written.id, friendDeviceId: friend.device.id, permission: "write",
    });
    assert.equal(granted.status, 201);
    await validateEvent(watchingShare, "share.updated", true);
    const toggled = await authorized(origin, `/v1/notes/${written.id}/tasks/toggle`, "POST", { lineIndex: 0 }, friend);
    assert.equal(toggled.status, 200);
    assert.equal(toggled.body.note.tasks[0].completed, true);

    const attachment = await authorized(origin, `/v1/notes/${written.id}/attachments`, "POST", {
      filename: "café.txt", dataBase64: Buffer.from("Gerado em Go").toString("base64"),
    }, friend);
    assert.equal(attachment.status, 201);
    assert.equal(attachment.body.attachment.filename, "caf_.txt");
    const conflict = await authorized(origin, `/v1/notes/${written.id}`, "PUT", { title: "Desatualizado", baseVersion: 1 }, friend);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.conflictCopy.conflictOf, written.id);
    assert.equal((await authorized(origin, `/v1/notes/${conflict.body.conflictCopy.id}`, "GET", undefined, friend)).status, 200);

    const mutation = {
      mutations: [{ id: "same-sync", op: "upsert", noteId: written.id, baseVersion: 2, title: "Atualizada" }],
    };
    const priorPath = written.filePath;
    const requests = await Promise.all(Array.from({ length: 8 }, () => authorized(origin, "/v1/sync/push", "POST", mutation)));
    for (const request of requests) {
      assert.equal(request.status, 200);
      assert.deepEqual(request.body, requests[0].body);
    }
    written = requests[0].body.results[0].note;
    assert.equal(written.version, 3);
    assert.equal(written.title, "Atualizada");
    assert.equal(existsSync(join(dir, "vault", priorPath)), false);
    assert.equal(existsSync(join(dir, "vault", written.filePath)), true);
    assert.equal((await authorized(origin, `/v1/shares/${granted.body.share.id}`, "DELETE")).status, 200);
    assert.equal((await authorized(origin, `/v1/notes/${written.id}`, "GET", undefined, friend)).status, 404);

    const blocker = join(dir, "vault", "projetos");
    writeFileSync(blocker, "block the outbox temporarily");
    assert.equal((await authorized(origin, "/v1/sync/push", "POST", pending)).status, 500);
    rmSync(blocker);
  });

  await withCandidate(async (origin) => {
    const discovery = await (await fetch(origin + "/.well-known/suite-service.json")).json();
    assert.equal(discovery.suite, "selfstream");
    assert.equal(discovery.app, "nota-bene");
    assert.equal((await fetch(origin + discovery.healthPath)).status, 200);

    const privateRoute = await authorized(origin, "/v1/admin/pair/secret", "POST", {
      urls: ["https://192.168.1.97:8530"],
    });
    assert.equal(privateRoute.body.uri, null);
    const invitation = await authorized(origin, "/v1/admin/pair/secret", "POST", {
      urls: ["https://hub.mesh.example:8530/"],
    });
    assert.equal(invitation.status, 200);
    const requestURI = new URL(invitation.body.uri);
    assert.equal(requestURI.protocol, "caderno:");
    assert.equal(requestURI.searchParams.get("url"), "https://hub.mesh.example:8530");
    assert.equal(requestURI.searchParams.get("pair"), invitation.body.secret);
    assert.match(invitation.body.qrDataUrl, /^data:image\/png;base64,iVBORw0KGgo/);
    const nonce = "0123456789abcdef";
    const claim = await authorized(origin, "/v1/pair/claim", "POST", {
      secret: invitation.body.secret, nonce, device: "Par de teste", platform: "android",
    });
    assert.equal(claim.status, 202);
    assert.equal(Number(claim.body.code), Number(computeVerificationCode(invitation.body.secret, nonce)));
    const approved = await authorized(origin, `/v1/admin/pair/approve/${claim.body.requestId}`, "POST", { role: "friend" });
    assert.equal(approved.status, 200);
    const poll = async (method, suffix) => fetch(origin + `/v1/pair/claim/${claim.body.requestId}` + suffix, {
      method, headers: { "X-Pair-Secret": invitation.body.secret },
    });
    const delivered = await (await poll("GET", "")).json();
    assert.equal(delivered.status, "approved");
    assert.equal((await authorized(origin, "/v1/pair", "GET", undefined, delivered)).body.role, "friend");
    assert.equal((await poll("POST", "/ack")).status, 200);
    assert.equal((await (await poll("GET", "")).json()).token, undefined);
    assert.equal(readFileSync(join(dir, "devices.json"), "utf8").includes(delivered.token), false);
    const blockedBootstrap = await fetch(origin + "/v1/admin/bootstrap-local", {
      method: "POST", headers: { "X-Forwarded-For": "192.0.2.12" },
    });
    assert.equal(blockedBootstrap.status, 403);
    const bootstrap = await fetch(origin + "/v1/admin/bootstrap-local", { method: "POST" });
    assert.equal(bootstrap.status, 200);
    const localDevice = await bootstrap.json();
    assert.equal((await authorized(origin, "/v1/pair", "GET", undefined, localDevice)).body.role, "owner");
    const revokedStream = await eventStream(origin, delivered);
    assert.equal((await authorized(origin, `/v1/admin/devices/${delivered.deviceId}`, "DELETE")).status, 200);
    assert.equal(await revokedStream.text(), "");
    assert.equal((await authorized(origin, "/v1/pair", "GET", undefined, delivered)).status, 401);

    const recovered = await authorized(origin, "/v1/sync/push", "POST", pending);
    assert.equal(recovered.status, 200);
    const n = recovered.body.results[0].note;
    assert.equal(n.version, 1);
    assert.match(readFileSync(join(dir, "vault", n.filePath), "utf8"), /Reabertura/);
    const stale = await authorized(origin, `/v1/notes/${n.id}?baseVersion=0`, "DELETE");
    assert.equal(stale.status, 409);
    assert.equal((await authorized(origin, `/v1/notes/${n.id}?baseVersion=1`, "DELETE")).status, 200);
    assert.equal(existsSync(join(dir, "vault", n.filePath)), false);
    for (const [path, expected] of [["/notebooks", "<title>Nota Bene</title>"], ["/asset.js", "export {}; "]]) {
      assert.equal(await (await fetch(origin + path)).text(), expected);
    }
    assert.equal((await fetch(origin + "/v1/unknown")).status, 404);
    const source = join(dir, "vault", "caixa-de-entrada", "arquivo-solto.md");
    writeFileSync(source, "Nota externa com âmbar.\n");
    const deny = await fetch(origin + "/v1/admin/reindex", {
      method: "POST", headers: { Origin: "https://other.example" },
    });
    assert.equal(deny.status, 403);
    await authorized(origin, "/v1/admin/reindex", "POST");
    const countAgain = await authorized(origin, "/v1/admin/reindex", "POST");
    assert.equal(countAgain.status, 200);
    assert.equal(countAgain.body.imported, 0);
    assert.equal((await authorized(origin, "/v1/search?q=ambar&mode=fts")).body.hits.length, 1);
    assert.equal(readFileSync(source, "utf8"), "Nota externa com âmbar.\n");
    written = (await authorized(origin, `/v1/notes/${written.id}`)).body.note;
    const changes = await authorized(origin, `/v1/sync/changes?since=${n.seq}`);
    assert.equal(changes.body.changes.find((change) => change.id === n.id).version, 2);
  });


  const modelInputs = [];
  let unavailable = false;
  const ollamaMock = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    modelInputs.push({ url: req.url, payload });
    res.setHeader("Content-Type", "application/json");
    if (unavailable || req.url === "/api/embed") {
      res.statusCode = 503;
      return res.end("{}");
    }
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [] }));
    if (req.url === "/api/embeddings") return res.end(JSON.stringify({ embedding: [1, 2, 3] }));
    if (req.url === "/api/chat") {
      return res.end(JSON.stringify({ message: { content: "Resposta do Ollama de teste." } }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  ollamaMock.listen(0, "127.0.0.1");
  await once(ollamaMock, "listening");
  try {
    await withCandidate(async (origin) => {
      let reply = await authorized(origin, "/v1/search?q=caf%C3%A9&mode=hybrid", "GET", undefined, friend);
      assert.equal(reply.body.modeUsed, "hybrid");
      assert.equal(reply.body.fallback, false);
      assert.deepEqual(reply.body.hits.find(({ note }) => note.id === shared.id)?.matchedBy, ["fts", "semantic"]);
      assert.ok(reply.body.hits.every(({ note }) => note.id !== hidden.id));
      reply = await authorized(origin, "/v1/ai/ask", "POST", { question: "café" }, friend);
      assert.equal(reply.body.mode, "ollama-rag");
      assert.equal(reply.body.answer, "Resposta do Ollama de teste.");
      assert.ok(reply.body.citations.every(({ noteId }) => noteId !== hidden.id));
      const chat = modelInputs.find(({ url }) => url === "/api/chat");
      assert.ok(chat.payload.messages[1].content.includes("Café"));
      assert.ok(!chat.payload.messages[1].content.includes("privado"));
      assert.equal((await (await fetch(origin + "/healthz")).json()).ollamaAvailable, true);
      unavailable = true;
      reply = await authorized(origin, "/v1/search?q=caf%C3%A9", "GET", undefined, friend);
      assert.equal(reply.body.semanticStatus, "unavailable");
      assert.equal(reply.body.fallback, true);
      assert.ok(reply.body.hits.length > 0);
      reply = await authorized(origin, "/v1/ai/ask", "POST", { question: "café" }, friend);
      assert.equal(reply.body.mode, "extractive-fallback");
      assert.ok(reply.body.citations.length > 0);
    }, { OLLAMA_ENABLED: "true", OLLAMA_URL: `http://127.0.0.1:${ollamaMock.address().port}` });
  } finally {
    await new Promise((resolve, reject) => ollamaMock.close((err) => err ? reject(err) : resolve()));
  }

  const reopened = await createCadernoApp({ dataDir: dir, ollama });
  try {
    const original = reopened.store.getNoteById(actor, written.id);
    assert.equal(original.title, written.title);
    assert.equal(original.version, written.version);
    assert.equal(original.tasks[0].completed, true);
    assert.equal(original.attachments.length, 1);
    assert.equal(reopened.store.getNoteById(actor, "pending-note"), null);
    assert.equal(reopened.store.searchFts(actor, "atualizada")[0].note.id, written.id);
  } finally {
    await reopened.close();
  }

});
