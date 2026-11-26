# Contribuindo com o Caderno

Obrigado pelo interesse em contribuir com o **Caderno**, parte da **Barreto Personal Suite**!

## Licença e Atribuição

Todo o código deste repositório é licenciado sob **GNU AGPL-3.0-or-later** ([LICENSE](LICENSE)). Ao abrir um Pull Request, você concorda em licenciar sua contribuição sob GNU AGPL-3.0-or-later preservando os avisos de copyright e atribuição originais a **Diego Barreto**.

## Princípios do Projeto

1. **Local-First & Zero Lock-in**: toda nota vive em arquivo Markdown legível em disco; SQLite FTS5 é um índice reconstruível.
2. **Privacidade Estrita**: zero telemetria, zero serviços externos obrigatórios, zero URLs/tokens pessoais hardcoded.
3. **Pareamento v2 da Suite**: qualquer alteração no fluxo de conexão deve preservar compatibilidade total com o vetor de teste `625877` (`npm run verify:vector`) e manter configurações manuais sob a seção recolhida **Avançado**.
4. **Degradação Graciosa**: recursos opcionais como busca semântica via Ollama devem sempre degradar de forma limpa para FTS5 quando offline.

## Desenvolvimento Local

Requisitos: **Go >= 1.25** para o Hub e **Node.js >= 22.13** para os clientes e a suíte de paridade com o servidor anterior.

```bash
npm ci
npm ci --prefix mobile
npm run dev:server   # API em http://127.0.0.1:4530
npm run dev:web      # PWA em http://127.0.0.1:5173
```

## Validação antes do Pull Request

```bash
npm run typecheck
npm run build
npm run build:mobile
npx playwright install chromium
npm run test:web
npm test
npm run verify:vector
npm run lint:hygiene
```
