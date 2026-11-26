import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCadernoApp } from "../../server/src/app.ts";

test("Go reads a legacy SQLite vault and serves the same authorized resources", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nota-bene-go-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  const withCandidate = async (validate) => {
    const child = spawn(bin, [], {
      env: { ...process.env, CADERNO_DATA_DIR: dir, CADERNO_PORT: "0", OLLAMA_ENABLED: "false" },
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
});
