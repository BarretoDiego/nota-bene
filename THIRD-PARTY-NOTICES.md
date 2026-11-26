# Third-Party Notices — Caderno

O **Caderno** é software livre licenciado sob **GNU AGPL-3.0-or-later** (Copyright © 2026 Diego Barreto — <https://github.com/BarretoDiego>).

Este projeto utiliza os seguintes pacotes open source de terceiros:

| Pacote | Licença | Uso |
|---|---|---|
| [Fastify](https://fastify.dev/) (`fastify`, `@fastify/cors`, `@fastify/static`) | MIT | Servidor HTTP da referência Node nos testes de paridade |
| [node-qrcode](https://github.com/soldair/node-qrcode) (`qrcode`) | MIT | Geração de QR Codes na referência Node |
| [React & React DOM](https://react.dev/) (`react`, `react-dom`) | MIT | Interface do Web PWA |
| [Lucide](https://lucide.dev/) (`lucide-react`) | ISC | Ícones vetoriais |
| [Vite](https://vite.dev/) (`vite`, `@vitejs/plugin-react`) | MIT | Bundler de desenvolvimento e produção do Web PWA |
| [Expo & React Native](https://expo.dev/) (`expo`, `react-native`, `expo-secure-store`, `expo-camera`, `@react-native-async-storage/async-storage`) | MIT | Aplicativo mobile iOS e Android (`dev.barreto.caderno`) |
| [React Native URL Polyfill](https://github.com/charpeni/react-native-url-polyfill) | MIT | Parsing de URLs no mobile |
| [React Native Safe Area Context](https://github.com/AppAndFlow/react-native-safe-area-context) | MIT | Layout nas áreas seguras do mobile |
| [TypeScript](https://www.typescriptlang.org/) (`typescript`, `tsx`) | Apache-2.0 / MIT | Tipagem estática e execução de desenvolvimento/testes |
| [SQLite](https://www.sqlite.org/) (via `modernc.org/sqlite` e Node.js `node:sqlite`) | Public Domain | Índice WAL + FTS5 local |
| [modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite) | BSD-3-Clause | Driver SQLite Go sem CGO |
| [Go QR Code](https://github.com/skip2/go-qrcode) | MIT | Geração de QR Codes do Hub Go |
| [godotenv](https://github.com/joho/godotenv) | MIT | Leitura do arquivo de configuração `.env` |
| [Google UUID](https://github.com/google/uuid) | BSD-3-Clause | IDs dos recursos |
| [golang.org/x/text](https://pkg.go.dev/golang.org/x/text) | BSD-3-Clause | Normalização e ordenação de texto |

Os textos completos das licenças dos pacotes instalados podem ser inspecionados nos respectivos diretórios `node_modules/*/LICENSE`.
