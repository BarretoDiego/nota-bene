# Nota Bene Hub em Go

Candidato de migração com SQLite WAL + FTS5 compatível com o Hub Node.
Implementa saúde, leitura autenticada de cadernos, notas, backlinks, anexos,
tarefas, tags, compartilhamentos, busca FTS e paginação delta.

Para validar contra dados e credenciais escritos pelo Hub Node, rode a partir
da raiz do repositório com Go 1.24+ e Node 22.13+:

```sh
npm ci
node --import tsx --test server-go/test/legacy-parity.mjs
```

Para executar manualmente com uma cópia dos dados:

```sh
cd server-go
CADERNO_DATA_DIR=/caminho/para/copia-do-data CADERNO_PORT=0 OLLAMA_ENABLED=false go run ./cmd/caderno
```

O log mostra a porta selecionada para o listener local. A configuração normal
do Hub ainda usa o servidor Node. O corte depende da paridade nas mutações,
pareamento, eventos, descoberta, PWA e integração semântica com Ollama.
