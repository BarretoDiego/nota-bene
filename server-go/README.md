# Nota Bene Hub em Go

Candidato de migração com SQLite WAL + FTS5 compatível com o Hub Node.
Implementa saúde, cadernos, notas, backlinks, anexos, tarefas, tags,
compartilhamentos, busca FTS, paginação delta, eventos SSE, captura de voz e rápida e recebimento idempotente das
mutações. O SQLite registra as alterações de arquivos junto com a mutação e
reprocessa operações pendentes ao reabrir.

Para validar contra dados e credenciais escritos pelo Hub Node, rode a partir
da raiz do repositório com Go 1.25+ e Node 22.13+:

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
do Hub ainda usa o servidor Node. A PWA compilada e a reindexação do vault já estão ligadas ao candidato.
O corte depende da paridade em pareamento, descoberta e integração semântica
com Ollama. Use apenas uma instância por
diretório durante a migração e conclua o reprocessamento dos arquivos antes
de reabrir a cópia no servidor Node.
