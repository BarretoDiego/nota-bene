import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createCadernoApp, type CadernoAppContext } from "../src/app.js";
import {
  buildPairingUri,
  computeVerificationCode,
  formatVerificationCode,
  PAIRING_TEST_VECTOR,
} from "../src/pairing.js";

let tmpDir: string;
let ctx: CadernoAppContext;
let baseUrl: string;
let ownerToken: string;
let friendToken: string;
let friendDeviceId: string;

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "caderno-e2e-"));
  ctx = await createCadernoApp({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir,
    serverName: "Caderno Teste",
    publicUrls: ["https://exemplo-homelab.exemplo-tailnet.ts.net:8530"],
    ollama: {
      enabled: true,
      // Porta fechada propositalmente para testar fallback gracioso por padrão
      url: "http://127.0.0.1:19999",
      embedModel: "nomic-embed-text",
      chatModel: "llama3.2:3b",
      timeoutMs: 800,
    },
  });

  const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
});

after(async () => {
  await ctx.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

test("1. Pareamento v2: vetor oficial 625877, fluxo completo, 0600 hash-only e limites", async () => {
  // Vetor obrigatório da suite
  const code = computeVerificationCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
  assert.equal(code, "625877");
  assert.equal(formatVerificationCode(code), "625 877");

  // URI builder exige fp para LAN, mas não exige para *.ts.net
  const tsUri = buildPairingUri({
    scheme: "caderno",
    name: "Meu Hub",
    pair: PAIRING_TEST_VECTOR.secret,
    urls: ["https://hub.example.ts.net:8530"],
  });
  assert.ok(tsUri.startsWith("caderno://pair?v=2"));
  assert.throws(() =>
    buildPairingUri({
      scheme: "caderno",
      name: "Meu Hub",
      pair: PAIRING_TEST_VECTOR.secret,
      urls: ["https://192.168.1.50:8530"],
    }),
  );

  // Passo 1: Admin gera segredo efêmero + QR
  const secretRes = await fetch(`${baseUrl}/v1/admin/pair/secret`, { method: "POST" });
  assert.equal(secretRes.status, 200);
  const secretBody = (await secretRes.json()) as {
    secret: string;
    uri: string;
    qrDataUrl: string;
  };
  assert.match(secretBody.secret, /^[0-9a-f]{32}$/);
  assert.ok(secretBody.uri.startsWith("caderno://pair?v=2"));
  assert.ok(secretBody.qrDataUrl.startsWith("data:image/png;base64,"));

  // Passo 2: Cliente faz claim e valida código localmente
  const nonce = "0123456789abcdef";
  const expectedLocalCode = computeVerificationCode(secretBody.secret, nonce);
  const claimRes = await fetch(`${baseUrl}/v1/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: secretBody.secret,
      device: "Galaxy S24+",
      platform: "android",
      nonce,
    }),
  });
  assert.equal(claimRes.status, 202);
  const claimBody = (await claimRes.json()) as { requestId: string; code: string };
  assert.equal(claimBody.code, expectedLocalCode);

  // Pending lista o claim
  const pendingRes = await fetch(`${baseUrl}/v1/admin/pair/pending`);
  const pendingBody = (await pendingRes.json()) as { pending: Array<{ requestId: string }> };
  assert.equal(pendingBody.pending.length, 1);
  assert.equal(pendingBody.pending[0].requestId, claimBody.requestId);

  // Poll antes da aprovação -> pending
  const pollBefore = await fetch(`${baseUrl}/v1/pair/claim/${claimBody.requestId}`, {
    headers: { "X-Pair-Secret": secretBody.secret },
  });
  assert.equal(((await pollBefore.json()) as { status: string }).status, "pending");

  // Passo 3: Admin aprova como owner
  const approveRes = await fetch(`${baseUrl}/v1/admin/pair/approve/${claimBody.requestId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "owner" }),
  });
  assert.equal(approveRes.status, 200);

  // Segredo usado retorna 410 secret_used em nova tentativa
  const reuseRes = await fetch(`${baseUrl}/v1/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: secretBody.secret,
      device: "Invasor",
      nonce: "fedcba9876543210",
    }),
  });
  assert.equal(reuseRes.status, 410);

  // Passo 4: Poll recebe token + ACK apaga cópia em memória
  const pollApproved = await fetch(`${baseUrl}/v1/pair/claim/${claimBody.requestId}`, {
    headers: { "X-Pair-Secret": secretBody.secret },
  });
  const approvedBody = (await pollApproved.json()) as {
    status: string;
    token: string;
    deviceId: string;
    role: string;
  };
  assert.equal(approvedBody.status, "approved");
  assert.match(approvedBody.token, /^[0-9a-f]{64}$/);
  assert.equal(approvedBody.role, "owner");
  ownerToken = approvedBody.token;

  const ackRes = await fetch(`${baseUrl}/v1/pair/claim/${claimBody.requestId}/ack`, {
    method: "POST",
    headers: { "X-Pair-Secret": secretBody.secret },
  });
  assert.equal(ackRes.status, 200);

  // Após ACK, token não é mais reentregue
  const pollAfterAck = await fetch(`${baseUrl}/v1/pair/claim/${claimBody.requestId}`, {
    headers: { "X-Pair-Secret": secretBody.secret },
  });
  const afterAckBody = (await pollAfterAck.json()) as { status: string; token?: string };
  assert.equal(afterAckBody.status, "approved");
  assert.equal(afterAckBody.token, undefined);

  // Verifica devices.json: permissão 0600 e sem token em texto claro
  const devicesRaw = readFileSync(ctx.config.devicesFile, "utf8");
  assert.ok(!devicesRaw.includes(ownerToken), "Token em texto claro nunca deve estar em devices.json");
  assert.equal(statSync(ctx.config.devicesFile).mode & 0o777, 0o600);

  // GET /v1/pair autenticado confirma pareamento
  const verifyRes = await fetch(`${baseUrl}/v1/pair`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(verifyRes.status, 200);
  const verifyBody = (await verifyRes.json()) as { app: string; role: string };
  assert.equal(verifyBody.app, "caderno");
  assert.equal(verifyBody.role, "owner");

  // Valida limite de 5 claims por segredo (429 too_many_claims)
  const s2 = (await (await fetch(`${baseUrl}/v1/admin/pair/secret`, { method: "POST" })).json()) as {
    secret: string;
  };
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${baseUrl}/v1/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: s2.secret,
        device: `Test ${i}`,
        nonce: `0123456789abcde${i}`,
      }),
    });
    assert.equal(r.status, 202);
  }
  const sixth = await fetch(`${baseUrl}/v1/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: s2.secret,
      device: "Test 6",
      nonce: "1123456789abcdef",
    }),
  });
  assert.equal(sixth.status, 429);

  // Parear também um dispositivo amigo para testes de compartilhamento
  const sf = (await (await fetch(`${baseUrl}/v1/admin/pair/secret`, { method: "POST" })).json()) as {
    secret: string;
  };
  const cf = (await (
    await fetch(`${baseUrl}/v1/pair/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: sf.secret,
        device: "iPhone do Amigo",
        platform: "ios",
        nonce: "abcdef0123456789",
      }),
    })
  ).json()) as { requestId: string };
  await fetch(`${baseUrl}/v1/admin/pair/approve/${cf.requestId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "friend", user: { displayName: "Amigo" } }),
  });
  const pf = (await (
    await fetch(`${baseUrl}/v1/pair/claim/${cf.requestId}`, {
      headers: { "X-Pair-Secret": sf.secret },
    })
  ).json()) as { token: string; deviceId: string };
  friendToken = pf.token;
  friendDeviceId = pf.deviceId;
});

test("2. Descoberta da Suite (/.well-known/suite-service.json) e /healthz", async () => {
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as { ok: boolean; app: string };
  assert.equal(health.ok, true);
  assert.equal(health.app, "caderno");

  const manifestRes = await fetch(`${baseUrl}/.well-known/suite-service.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    suite: string;
    app: string;
    pairing: { version: number; scheme: string; claimPath: string };
    license: string;
    capabilities: string[];
  };
  assert.equal(manifest.suite, "barreto-suite");
  assert.equal(manifest.app, "caderno");
  assert.equal(manifest.pairing.version, 2);
  assert.equal(manifest.pairing.scheme, "caderno://pair");
  assert.equal(manifest.license, "AGPL-3.0-or-later");
  assert.ok(manifest.capabilities.includes("dita-voice-capture"));
  assert.ok(manifest.capabilities.includes("ollama-semantic-search"));
});

test("3. Markdown Local-First, Backlinks [[nota]], #tags, Tarefas e Busca FTS5", async () => {
  // Cria nota alvo "Arquitetura Homelab"
  const n1Res = await fetch(`${baseUrl}/v1/notes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      title: "Arquitetura Homelab",
      body: "Servidor rodando Tailscale Serve e café fresquinho #infra #homelab\n\n- [ ] Configurar backup semanal @2026-11-30 !alta",
      notebookId: "nb_projects",
      pinned: true,
    }),
  });
  assert.equal(n1Res.status, 201);
  const { note: n1 } = (await n1Res.json()) as {
    note: { id: string; filePath: string; tags: string[]; tasks: Array<{ lineIndex: number; completed: boolean; priority: string }> };
  };

  // Arquivo .md existe no disco com frontmatter legível
  const diskFile = join(ctx.config.vaultDir, n1.filePath);
  assert.ok(existsSync(diskFile), "Arquivo Markdown deve existir no disco");
  const rawMd = readFileSync(diskFile, "utf8");
  assert.ok(rawMd.includes('title: "Arquitetura Homelab"'));
  assert.ok(n1.tags.includes("infra") && n1.tags.includes("homelab"));
  assert.equal(n1.tasks.length, 1);
  assert.equal(n1.tasks[0].priority, "high");

  // Cria nota 2 referenciando [[Arquitetura Homelab]]
  const n2Res = await fetch(`${baseUrl}/v1/notes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      title: "Checklist de Rede",
      body: "Revisar portas definidas em [[Arquitetura Homelab]] antes do deploy #rede",
      notebookId: "nb_notes",
    }),
  });
  assert.equal(n2Res.status, 201);
  const { note: n2 } = (await n2Res.json()) as {
    note: { id: string; links: Array<{ targetTitle: string; targetNoteId: string | null }> };
  };
  assert.equal(n2.links[0].targetTitle, "Arquitetura Homelab");
  assert.equal(n2.links[0].targetNoteId, n1.id);

  // Busca nota 1 e confirma backlink reverso
  const n1Fetched = (await (
    await fetch(`${baseUrl}/v1/notes/${n1.id}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json()) as { note: { backlinks: Array<{ sourceNoteId: string; sourceTitle: string }> } };
  assert.equal(n1Fetched.note.backlinks.length, 1);
  assert.equal(n1Fetched.note.backlinks[0].sourceNoteId, n2.id);

  // Alterna tarefa e verifica persistência no arquivo .md
  const toggleRes = await fetch(`${baseUrl}/v1/notes/${n1.id}/tasks/toggle`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ lineIndex: n1.tasks[0].lineIndex, completed: true }),
  });
  assert.equal(toggleRes.status, 200);
  const updatedMd = readFileSync(diskFile, "utf8");
  assert.ok(updatedMd.includes("- [x] Configurar backup semanal"));

  // Busca FTS5 sem acento ("cafe" encontra "café")
  const searchRes = await fetch(`${baseUrl}/v1/search?q=cafe&mode=fts`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const searchBody = (await searchRes.json()) as { hits: Array<{ note: { id: string } }> };
  assert.ok(searchBody.hits.some((h) => h.note.id === n1.id));
});

test("4. Sync Delta + Detecção e Preservação de Conflitos sem perda de dados", async () => {
  const initialChanges = (await (
    await fetch(`${baseUrl}/v1/sync/changes?since=0`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json()) as { cursor: number; changes: Array<{ id: string }> };
  assert.ok(initialChanges.cursor >= 2);

  // Dispositivo A cria nota via sync push
  const pushCreate = (await (
    await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        mutations: [
          {
            op: "upsert",
            noteId: "note_sync_conflict_1",
            baseVersion: 0,
            title: "Plano de Viagem",
            body: "Versão inicial do roteiro",
            notebookId: "nb_notes",
          },
        ],
      }),
    })
  ).json()) as { results: Array<{ status: string; note: { version: number } }> };
  assert.equal(pushCreate.results[0].status, "applied");
  assert.equal(pushCreate.results[0].note.version, 1);

  // Dispositivo A atualiza para versão 2
  const pushV2 = (await (
    await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        mutations: [
          {
            op: "upsert",
            noteId: "note_sync_conflict_1",
            baseVersion: 1,
            title: "Plano de Viagem",
            body: "Versão 2 salva pelo Notebook",
            notebookId: "nb_notes",
          },
        ],
      }),
    })
  ).json()) as { results: Array<{ status: string; note: { version: number } }> };
  assert.equal(pushV2.results[0].status, "applied");
  assert.equal(pushV2.results[0].note.version, 2);

  // Dispositivo B tenta enviar edição offline baseada na versão obsoleta (baseVersion: 1) -> CONFLITO PRESERVADO!
  const pushConflict = (await (
    await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        mutations: [
          {
            op: "upsert",
            noteId: "note_sync_conflict_1",
            baseVersion: 1,
            title: "Plano de Viagem",
            body: "Edição offline do Celular que não pode ser perdida!",
            notebookId: "nb_notes",
          },
        ],
      }),
    })
  ).json()) as {
    results: Array<{
      status: string;
      note: { body: string; version: number };
      conflictCopy: { id: string; title: string; body: string; tags: string[]; filePath: string; conflictOf: string };
    }>;
  };

  assert.equal(pushConflict.results[0].status, "conflict");
  assert.equal(pushConflict.results[0].note.version, 2);
  assert.equal(pushConflict.results[0].note.body, "Versão 2 salva pelo Notebook");
  assert.ok(pushConflict.results[0].conflictCopy);
  assert.equal(pushConflict.results[0].conflictCopy.conflictOf, "note_sync_conflict_1");
  assert.ok(pushConflict.results[0].conflictCopy.tags.includes("conflito"));
  assert.ok(
    existsSync(join(ctx.config.vaultDir, pushConflict.results[0].conflictCopy.filePath)),
    "Cópia de conflito também deve estar salva como .md no disco",
  );

  // Delta sync desde o cursor anterior traz somente as notas novas/atualizadas
  const delta = (await (
    await fetch(`${baseUrl}/v1/sync/changes?since=${initialChanges.cursor}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json()) as { changes: Array<{ id: string }> };
  assert.ok(delta.changes.some((c) => c.id === "note_sync_conflict_1"));
  assert.ok(delta.changes.some((c) => c.id === pushConflict.results[0].conflictCopy.id));
});

test("5. Captura por Voz (Dita) extrai tarefas, prazos, tags e auto-backlinks", async () => {
  const voiceRes = await fetch(`${baseUrl}/v1/capture/voice`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      text: "Ideias para atualizar Arquitetura Homelab hashtag produtividade. Comprar SSD NVMe amanhã. Lembrar de revisar firewall hoje.",
    }),
  });
  assert.equal(voiceRes.status, 201);
  const voiceBody = (await voiceRes.json()) as {
    note: {
      id: string;
      notebookId: string;
      body: string;
      tags: string[];
      source: string;
      tasks: Array<{ text: string; dueDate: string | null }>;
      links: Array<{ targetTitle: string }>;
    };
    extracted: { tasksCount: number; linkedTitles: string[] };
  };

  assert.equal(voiceBody.note.notebookId, "nb_inbox");
  assert.equal(voiceBody.note.source, "dita-voice");
  assert.ok(voiceBody.note.tags.includes("dita"));
  assert.ok(voiceBody.note.tags.includes("voz"));
  assert.ok(voiceBody.note.tags.includes("produtividade"));
  assert.equal(voiceBody.extracted.tasksCount, 2);
  assert.equal(voiceBody.note.tasks.length, 2);
  assert.ok(voiceBody.note.tasks.every((t) => Boolean(t.dueDate)));
  assert.ok(voiceBody.note.body.includes("[[Arquitetura Homelab]]"));
  assert.ok(voiceBody.extracted.linkedTitles.includes("Arquitetura Homelab"));
});

test("6. Busca Híbrida e Q&A: fallback gracioso sem Ollama + integração real com Ollama mock", async () => {
  // 6a. Ollama indisponível (porta 19999 fechada) -> degrada graciosamente para FTS5
  const fallbackSearch = (await (
    await fetch(`${baseUrl}/v1/search?q=firewall&mode=hybrid`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
  ).json()) as { modeUsed: string; semanticStatus: string; fallback: boolean; hits: Array<{ note: { id: string } }> };

  assert.equal(fallbackSearch.modeUsed, "fts");
  assert.equal(fallbackSearch.semanticStatus, "unavailable");
  assert.equal(fallbackSearch.fallback, true);
  assert.ok(fallbackSearch.hits.length >= 1);

  const fallbackAsk = (await (
    await fetch(`${baseUrl}/v1/ai/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ question: "O que preciso fazer sobre firewall?" }),
    })
  ).json()) as { mode: string; ollamaAvailable: boolean; citations: Array<{ noteId: string }> };

  assert.equal(fallbackAsk.mode, "extractive-fallback");
  assert.equal(fallbackAsk.ollamaAvailable, false);
  assert.ok(fallbackAsk.citations.length >= 1);

  // 6b. Mock Ollama local ativo -> testa busca semântica + RAG com citações
  const mockOllama: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tags") {
        res.end(JSON.stringify({ models: [{ name: "nomic-embed-text" }, { name: "llama3.2:3b" }] }));
        return;
      }
      if (req.url === "/api/embed") {
        const body = JSON.parse(raw) as { input: string };
        const t = body.input.toLowerCase();
        // Vetor simples de 3 dimensões: [infra/rede, viagem, culinaria]
        const vec = [
          t.includes("homelab") || t.includes("tailscale") || t.includes("servidor") ? 0.95 : 0.05,
          t.includes("viagem") || t.includes("roteiro") ? 0.95 : 0.05,
          t.includes("receita") || t.includes("bolo") ? 0.95 : 0.05,
        ];
        res.end(JSON.stringify({ embeddings: [vec] }));
        return;
      }
      if (req.url === "/api/chat") {
        res.end(
          JSON.stringify({
            message: {
              content:
                "Segundo [[Arquitetura Homelab]], seu servidor usa Tailscale Serve e possui backup semanal.",
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, "127.0.0.1", () => resolve()));
  const mockAddr = mockOllama.address();
  const mockPort = typeof mockAddr === "object" && mockAddr ? mockAddr.port : 0;

  const tmpDir2 = mkdtempSync(join(tmpdir(), "caderno-ollama-"));
  const ctx2 = await createCadernoApp({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDir2,
    ollama: {
      enabled: true,
      url: `http://127.0.0.1:${mockPort}`,
      embedModel: "nomic-embed-text",
      chatModel: "llama3.2:3b",
      timeoutMs: 3000,
    },
  });
  const url2 = await ctx2.app.listen({ host: "127.0.0.1", port: 0 });
  const { token: tok2 } = ctx2.pairing.issueDeviceDirect({ name: "Mac", role: "owner" });

  await fetch(`${url2}/v1/notes`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok2}` },
    body: JSON.stringify({
      title: "Arquitetura Homelab",
      body: "Servidor privado com Tailscale Serve",
    }),
  });

  // Consulta semântica pura ("servidor" não precisa estar na query exata se embeddings aproximarem)
  const semRes = (await (
    await fetch(`${url2}/v1/search?q=servidor&mode=hybrid`, {
      headers: { Authorization: `Bearer ${tok2}` },
    })
  ).json()) as { modeUsed: string; semanticStatus: string; fallback: boolean; hits: Array<{ matchedBy: string[] }> };
  assert.equal(semRes.modeUsed, "hybrid");
  assert.equal(semRes.semanticStatus, "ok");
  assert.equal(semRes.fallback, false);
  assert.ok(semRes.hits[0].matchedBy.includes("semantic"));

  const ragRes = (await (
    await fetch(`${url2}/v1/ai/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok2}` },
      body: JSON.stringify({ question: "Como funciona meu servidor?" }),
    })
  ).json()) as { mode: string; ollamaAvailable: boolean; answer: string; citations: Array<{ title: string }> };
  assert.equal(ragRes.mode, "ollama-rag");
  assert.equal(ragRes.ollamaAvailable, true);
  assert.ok(ragRes.answer.includes("[[Arquitetura Homelab]]"));
  assert.equal(ragRes.citations[0].title, "Arquitetura Homelab");

  await ctx2.close();
  await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
  rmSync(tmpDir2, { recursive: true, force: true });
});

test("7. Compartilhamento com Amigos (Tailscale) e Isolamento de Permissões", async () => {
  // Amigo sem compartilhamento vê 0 notas e não acessa admin
  const friendEmpty = (await (
    await fetch(`${baseUrl}/v1/notes`, {
      headers: { Authorization: `Bearer ${friendToken}` },
    })
  ).json()) as { notes: unknown[] };
  assert.equal(friendEmpty.notes.length, 0);

  // Admin com X-Forwarded-For (simulando proxy Tailscale Serve) rejeita amigo com 403
  const adminBlocked = await fetch(`${baseUrl}/v1/admin/devices`, {
    headers: {
      Authorization: `Bearer ${friendToken}`,
      "X-Forwarded-For": "100.64.0.22",
    },
  });
  assert.equal(adminBlocked.status, 403);

  // Owner cria uma nota e compartilha como somente leitura com o amigo
  const { note: sharedNote } = (await (
    await fetch(`${baseUrl}/v1/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ title: "Receita de Pão de Queijo", body: "Polvilho azedo e queijo meia cura" }),
    })
  ).json()) as { note: { id: string } };

  const shareRes = await fetch(`${baseUrl}/v1/shares`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({
      resourceType: "note",
      resourceId: sharedNote.id,
      friendDeviceId,
      permission: "read",
    }),
  });
  assert.equal(shareRes.status, 201);

  // Amigo agora vê exatamente 1 nota e não pode editá-la (403)
  const friendNotes = (await (
    await fetch(`${baseUrl}/v1/notes`, {
      headers: { Authorization: `Bearer ${friendToken}` },
    })
  ).json()) as { notes: Array<{ id: string }> };
  assert.equal(friendNotes.notes.length, 1);
  assert.equal(friendNotes.notes[0].id, sharedNote.id);

  const editDenied = await fetch(`${baseUrl}/v1/notes/${sharedNote.id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${friendToken}` },
    body: JSON.stringify({ body: "Tentativa de edição sem permissão" }),
  });
  assert.equal(editDenied.status, 403);
});

test("8. Eventos SSE em tempo real (/v1/events) notificam criação de nota", async () => {
  const controller = new AbortController();
  const sseRes = await fetch(`${baseUrl}/v1/events`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();

  // Lê evento inicial "connected"
  const firstChunk = await reader.read();
  const firstText = decoder.decode(firstChunk.value);
  assert.ok(firstText.includes("event: connected"));

  // Dispara captura rápida em paralelo
  await fetch(`${baseUrl}/v1/capture/quick`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ text: "Nota instantânea via SSE #realtime" }),
  });

  // Lê próximo chunk SSE
  const nextChunk = await reader.read();
  const nextText = decoder.decode(nextChunk.value);
  assert.ok(nextText.includes("event: capture.created"));
  assert.ok(nextText.includes("Nota instantânea via SSE"));

  controller.abort();
});

test("repetir um push preserva uma única versão e não sobrescreve notas de mesmo título no vault", async () => {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` };
  const push = async (mutations: unknown[]) => {
    const response = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST", headers, body: JSON.stringify({ mutations }),
    });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ results: Array<{ note: { version: number; filePath: string; id: string } }> }>;
  };
  const mutation = {
    id: "receipt-01", op: "upsert", noteId: "note_same-prefix-a", baseVersion: 0,
    title: "Cópias no vault", body: "Rascunho A",
  };
  const first = await push([mutation, { ...mutation, id: "receipt-02", noteId: "note_same-prefix-b", body: "Rascunho B" }]);
  assert.notEqual(first.results[0].note.filePath, first.results[1].note.filePath);
  assert.match(readFileSync(join(ctx.config.vaultDir, first.results[0].note.filePath), "utf8"), /Rascunho A/);
  assert.match(readFileSync(join(ctx.config.vaultDir, first.results[1].note.filePath), "utf8"), /Rascunho B/);
  const retry = await push([mutation]);
  assert.deepEqual(retry.results[0], first.results[0]);
});

test("delta de amigo inclui compartilhamentos concedidos após o cursor e sinaliza revogação", async () => {
  const owner = { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` };
  const friend = { Authorization: `Bearer ${friendToken}` };
  const created = await fetch(`${baseUrl}/v1/notes`, {
    method: "POST", headers: owner, body: JSON.stringify({ title: "Visibilidade de teste", body: "Compartilhada [[Privada]]" }),
  });
  const { note } = await created.json() as { note: { id: string } };
  const hiddenRef = await fetch(`${baseUrl}/v1/notes`, {
    method: "POST", headers: owner, body: JSON.stringify({ title: "Privada", body: "[[Visibilidade de teste]] trecho privado" }),
  });
  assert.equal(hiddenRef.status, 201);
  const pull = async (since: number) => {
    const response = await fetch(`${baseUrl}/v1/sync/changes?since=${since}`, { headers: friend });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ cursor: number; visibleNoteIds: string[]; changes: Array<{ id: string }> }>;
  };
  const old = await pull(0);
  assert.ok(!old.visibleNoteIds.includes(note.id));
  const shared = await fetch(`${baseUrl}/v1/shares`, { method: "POST", headers: owner, body: JSON.stringify({
    resourceType: "note", resourceId: note.id, friendDeviceId, permission: "read",
  }) });
  assert.equal(shared.status, 201);
  const { share } = await shared.json() as { share: { id: string } };
  const granted = await pull(old.cursor);
  assert.ok(granted.visibleNoteIds.includes(note.id));
  assert.ok(granted.changes.some(({ id }) => id === note.id));
  const visible = await fetch(`${baseUrl}/v1/notes/${note.id}`, { headers: friend });
  assert.equal(visible.status, 200);
  const { note: visibleNote } = await visible.json() as {
    note: { backlinks: unknown[]; links: Array<{ targetTitle: string; targetNoteId: string | null }> };
  };
  assert.deepEqual(visibleNote.backlinks, []);
  assert.deepEqual(visibleNote.links, [{ targetTitle: "Privada", targetNoteId: null }]);
  const revoked = await fetch(`${baseUrl}/v1/shares/${share.id}`, { method: "DELETE", headers: { Authorization: owner.Authorization } });
  assert.equal(revoked.status, 200);
  assert.ok(!(await pull(granted.cursor)).visibleNoteIds.includes(note.id));
});

test("admin local rejeita origem cruzada e APIs exigem Bearer", async () => {
  const crossOrigin = await fetch(`${baseUrl}/v1/admin/bootstrap-local`, {
    method: "POST", headers: { Origin: "https://external.example.org" },
  });
  assert.equal(crossOrigin.status, 403);
  const queryToken = await fetch(`${baseUrl}/v1/sync/changes?token=${encodeURIComponent(ownerToken)}`);
  assert.equal(queryToken.status, 401);
});

test("SSE de evento único usado pelo mobile fecha após notificar mudança", async () => {
  const signal = AbortSignal.timeout(4000);
  const pending = await fetch(`${baseUrl}/v1/events?wait=1`, {
    headers: { Authorization: `Bearer ${ownerToken}` }, signal,
  });
  const response = await fetch(`${baseUrl}/v1/capture/quick`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ text: "Evento para o mobile" }), signal,
  });
  assert.equal(response.status, 201);
  assert.match(await pending.text(), /event: capture.created/);
});
