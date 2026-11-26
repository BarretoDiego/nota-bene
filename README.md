# Caderno — Notas, Tarefas e Segundo Cérebro Local-First

Alternativa privada, gratuita e open source (**GNU AGPL-3.0-or-later**) ao Google Keep, Apple Notes e Notion — integrada à **Tailscale**, ao **Dita** (captura por voz) e ao **Ollama** (busca semântica e Q&A local) no seu Homelab.

## Principais Recursos

- **Markdown Local-First (Zero Lock-in)**: cada nota é gravada em disco como arquivo `.md` com frontmatter YAML legível + índice **SQLite WAL + FTS5** (busca instantânea sem distinção de acentos), `[[backlinks]]` bidirecionais, `#tags`, cadernos, notas fixadas, checklists com prazos e anexos.
- **Sync Delta + Preservação de Conflitos + SSE em Tempo Real**: `GET /v1/sync/changes?since=...`, `POST /v1/sync/push` com controle otimista (`baseVersion`) que preserva cópias de conflito sem perda de dados, e avisos por `GET /v1/events` (SSE) que acionam a sincronização dos clientes abertos.
- **Captura por Voz (Integração com o Dita)**: `POST /v1/capture/voice` e `POST /v1/capture/quick` recebem texto ditado, extraem tarefas (`- [ ] ...`), prazos (`hoje`, `amanhã`, datas) e `#tags`, salvando direto na **Caixa de Entrada**.
- **Busca Híbrida & Q&A Privado (Ollama)**: combina FTS5 com embeddings locais (`nomic-embed-text`) e perguntas sobre suas notas (`llama3.2:3b`) no Ollama (`http://127.0.0.1:11434`), degradando graciosamente para FTS5 quando o Ollama não está disponível.
- **Pareamento v2 da Suite & Compartilhamento pela Tailscale**: fluxo por QR Code (`caderno://pair?v=2...`) com verificação de 6 dígitos HMAC-SHA256 (vetor `625877`), tokens individuais por aparelho gravados apenas como hash SHA-256 (`0600`), e permissões de leitura e edição por nota ou caderno.
- **Web PWA + App Mobile (Expo / React Native)**: visual editorial limpo (modos **Papel** claro e **Tinta** escuro), alternância entre **Notas Rápidas**, **Editor Markdown** e **Tarefas / Hoje**, funcionamento **offline-first** e **Modo Demonstração** com dados locais e independentes do Hub.

## Portas e Descoberta

- **Localhost (bind exclusivo)**: `127.0.0.1:4530`
- **Tailscale Serve (HTTPS na tailnet)**: `8530` (`tailscale serve --bg --https=8530 http://127.0.0.1:4530`)
- **Descoberta da Suite**: `GET /.well-known/suite-service.json` e `GET /healthz`

## Desenvolvimento local

Use Go 1.25 ou superior para o Hub e Node.js 22.13 ou superior para compilar a PWA e executar as verificações. O Hub escuta em `127.0.0.1:4530`.

```bash
cp .env.example .env
npm ci
npm ci --prefix mobile
npm run dev:server
# Em outro terminal
npm run dev:web
```

Abra `http://127.0.0.1:5173` e escolha **Conectar ao Hub Local** para criar o primeiro aparelho dono. Depois de `npm run build`, execute `npm start` para iniciar o binário e servir a PWA em `http://127.0.0.1:4530`. Em um Homelab remoto, abra essa interface por um túnel SSH local, por exemplo `ssh -N -L 4530:127.0.0.1:4530 homelab`.

A partir da sessão dona, abra **Pareamento** para gerar o QR de convite e aprovar o código do novo aparelho. Para compartilhar com um amigo, aprove como **Amigo** e conceda leitura ou edição sobre a nota ou o caderno. O amigo vê os itens concedidos ao aparelho dele.

Para desenvolver o mobile, use `npm --prefix mobile run ios` ou `npm --prefix mobile run android` com a respectiva toolchain instalada. A conexão real usa o módulo TLS nativo do Caderno e precisa de uma build do app. Para abrir direto na demonstração, defina `VITE_DEMO_MODE=1` no build web ou `EXPO_PUBLIC_DEMO_MODE=1` na execução/build Expo. O perfil EAS `store-review-demo` já define a variável do mobile.

## Armazenamento

`CADERNO_DATA_DIR` concentra o cofre Markdown (`vault/`), anexos (`attachments/`), `caderno.db` e `devices.json`. Em disco de dados dedicado, siga a convenção da suite (`docs/storage-layout.md` no workspace): `CADERNO_DATA_DIR=<SUITE_DATA_ROOT>/caderno` na execução nativa/systemd, ou `CADERNO_HOST_DATA_DIR=<SUITE_DATA_ROOT>/caderno` no Docker Compose (vazio mantém o volume nomeado). A unit systemd usa `ProtectSystem=strict` e `ProtectHome=yes`: inclua o novo diretório em `ReadWritePaths` com um drop-in (`systemctl edit caderno`).

## Homelab

Em Linux, escolha `docker compose up -d --build` ou a [unit systemd](deploy/caderno.service). O Compose usa a rede do host para manter o Hub no loopback e acessar a instância local do Ollama. O volume `caderno-data` guarda o vault, SQLite, anexos e os hashes dos aparelhos. Para systemd, instale o binário em `/opt/caderno/server-go/dist/caderno`, copie a PWA compilada para `/opt/caderno/web/dist` e configure `/etc/caderno.env` a partir de [.env.example](.env.example), com caminho de dados absoluto. Inclua o volume inteiro no backup para preservar o histórico de sync e os anexos. O Hub Go abre o mesmo SQLite, vault, anexos e cadastro de dispositivos. Faça a troca com o Hub anterior parado e mantenha uma cópia do diretório de dados para rollback.

### Modo Easy (Tailscale)

1. Conecte o Hub e os aparelhos à tailnet e habilite MagicDNS e HTTPS.
2. Execute `./deploy/tailscale-serve.sh` para encaminhar a porta HTTPS `8530` ao Hub local.
3. Use `./deploy/tailscale-serve.sh --print-url` para obter a origem HTTPS. Se o Hub já consegue ler `tailscale status --json`, ele usa o nome e o sufixo MagicDNS anunciados pelo nó. Em Docker ou sem acesso ao CLI, informe a origem em `CADERNO_PUBLIC_URLS` e reinicie o Hub.

### Modo Full Self-Hosted (Headscale + Caddy)

1. Conecte os aparelhos e o Hub ao Headscale pelo cliente Tailscale. Configure MagicDNS ou DNS privado para que o seu hostname resolva para o IP mesh do Hub.
2. Use [Caddyfile.headscale.example](deploy/Caddyfile.headscale.example) no Caddy do mesmo host. Defina `CADERNO_HTTPS_HOST`, `CADERNO_MESH_IP`, `CADERNO_TLS_CERT` e `CADERNO_TLS_KEY`. Use um certificado válido para o hostname com cadeia completa, emitido via DNS-01. O Caddy escuta no endereço mesh e encaminha ao loopback. Se você gerencia os arquivos de certificado externamente, recarregue a configuração após a renovação.
3. Informe `https://<seu-hostname>:8530` em `CADERNO_PUBLIC_URLS` e autorize a porta `8530` aos aparelhos adequados nas ACLs do Headscale.

Nos dois modos, um domínio HTTPS usa a cadeia de confiança e a verificação de hostname do sistema, inclusive se resolver para um IP mesh. Rotas LAN, `.local` e IPs privados/CGNAT exigem o SHA-256 do certificado folha (DER) em `CADERNO_LAN_FINGERPRINT`. O app mobile verifica esse fingerprint durante a conexão TLS. A PWA usa uma rota DNS com certificado confiável porque o navegador não expõe a verificação de fingerprint para JavaScript.

## Captura pelo Dita e busca Ollama

Envie `POST /v1/capture/voice` com `Authorization: Bearer <token-do-aparelho>` e JSON `{"text":"Lembrar de ligar amanhã #pessoal"}`. O Hub também aceita `transcript` e oferece `POST /v1/capture/quick`. A detecção de tarefas e prazos opera sobre texto. Para áudio, transcreva no Dita antes do envio.

A busca usa SQLite FTS5 e, quando disponível, `nomic-embed-text` no Ollama. As perguntas usam `llama3.2:3b`. Quando o Ollama está indisponível, o Hub retorna trechos das notas encontradas. Ajuste os modelos e a origem do Ollama em [.env.example](.env.example).

## Validação

```bash
npm run typecheck
npm test
npm run verify:vector
npm run lint:hygiene
npm run build
npm run build:mobile   # bundles Expo para iOS e Android
npx playwright install chromium
npm run test:web
docker compose config --quiet
```

A CI valida os builds e o protocolo. A publicação da imagem e as builds assinadas EAS usam workflows separados. Para o EAS, vincule o projeto no diretório `mobile/`, configure as credenciais de assinatura e forneça `EXPO_TOKEN` no ambiente GitHub `mobile-release`.

## Caderno em uso

As capturas mostram a PWA em execução com notas sintéticas de uma horta comunitária, em uma aba isolada do T3 Code com viewport de 1440 × 900.

### Notas rápidas

![Caderno Web com Plano da horta fixado, três cartões de notas e filtros por caderno e tag](docs/screenshots/notas-rapidas.png)

A caixa de entrada exibe notas Markdown de uma horta fictícia. A nota fixada fica acima dos demais cartões.

### Markdown e backlinks

![Plano da horta em modo Leitura com checklist, link para Guia de irrigação e backlink do Caderno de observações](docs/screenshots/editor-markdown-backlinks.png)

O editor renderiza o Markdown, mostra as tarefas da nota e indica quais outras notas apontam para ela.

### Tarefas e prazos

![Painel de tarefas dividido em Hoje, Próximas e Sem Prazo e Concluídas](docs/screenshots/tarefas-hoje.png)

As tarefas vêm das notas. Separar vasos pequenos aparece entre as concluídas após ser marcada durante a captura.

### Busca e fallback FTS5

![Busca por irrigação e pergunta sobre rega com trechos das notas e links de referência](docs/screenshots/busca-fallback-fts5.png)

A busca encontra as notas no índice SQLite. Com o Ollama desativado, a pergunta retorna trechos citados via FTS5.

### Como reproduzir

Build capturado do commit `7c8ac3b2557ec76cce04e86df1d9b09192dee21a`, com o bundle web `index-DVMvMX4l.js`.

1. Execute `npm ci`, `npm run build` e `node scripts/screenshots-fixture.mjs` na raiz do Caderno. O script cria um vault temporário e escuta em uma porta livre de loopback.
2. Abra a URL que o script imprime em uma aba isolada e escolha **Conectar ao Hub Local**. A tela inicial mostra as notas rápidas.
3. Abra **Plano da horta** e selecione **Leitura**. Abra **Tarefas / Hoje** e marque **Separar vasos pequenos**.
4. Busque **irrigação**, pergunte **Quando devo regar as mudas?** e confira a resposta por trechos citados. Encerre o script para remover o vault temporário.

O [manifesto das imagens](docs/screenshots/manifest.json) é a fonte para o Portal, em `apps/caderno/docs/screenshots/manifest.json` a partir da raiz da Suite.

Capturas pendentes incluem o app nativo iOS e Android, pareamento em dois aparelhos, compartilhamento entre dono e amigo, envio pelo Dita e busca semântica e resposta gerada com Ollama ativo.

## Licença e Atribuição

Copyright © 2026 **Diego Barreto** (<https://github.com/BarretoDiego>).
Licenciado sob **GNU AGPL-3.0-or-later** — veja [LICENSE](LICENSE), [PRIVACY_POLICY.md](PRIVACY_POLICY.md), [CONTRIBUTING.md](CONTRIBUTING.md) e [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
