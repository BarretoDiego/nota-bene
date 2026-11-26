# Nota Bene Hub em Go

O Hub usa Go com SQLite WAL + FTS5 compatível com os dados do Hub Node.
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

O log mostra a porta selecionada para o listener local. Os atalhos, a imagem
Docker e a unit systemd iniciam o binário Go. A suíte de paridade usa o
servidor Node para gerar os dados anteriores e conferir a reabertura. Use apenas uma instância por
diretório durante a migração e conclua o reprocessamento dos arquivos antes
de reabrir a cópia no servidor Node.


## Medição local

Em macOS ARM64, com o mesmo banco de 80 notas, Ollama desabilitado e
ApacheBench em loopback com keep-alive, concorrência 10 e três rodadas de
1.000 requisições por rota após aquecimento:

| Cenário | Hub Node compilado | Hub Go |
|---|---:|---:|
| RSS após o primeiro healthcheck | 73.552 KiB | 20.672 KiB |
| Mediana da taxa em `/healthz` | 91.996 req/s | 97.991 req/s |
| Mediana da taxa em busca FTS de 15 resultados | 645 req/s | 1.234 req/s |

Nenhuma requisição falhou nessa medição. Os números cobrem a máquina local e
os dois endpoints medidos.
