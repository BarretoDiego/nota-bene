# Política de Privacidade — Caderno

**Última atualização:** 2026-11-24

O **Caderno** é um aplicativo gratuito e de código aberto (**GNU AGPL-3.0-or-later**) de notas, tarefas e segundo cérebro local-first, projetado para conectar seus dispositivos diretamente ao servidor privado escolhido por você (como seu computador pessoal ou homelab na sua rede Tailscale ou rede local).

## Dados Coletados

- **Nenhum dado pessoal é enviado aos desenvolvedores.** O aplicativo não possui telemetria, rastreadores, anúncios, contas em nuvem nem servidores centrais operados pelo autor.
- **Armazenamento local-first:** suas notas são gravadas em arquivos Markdown legíveis no seu servidor e em cache offline no seu dispositivo. Credenciais de pareamento (tokens exclusivos por aparelho) são armazenadas localmente usando os mecanismos seguros do sistema operacional (Keychain / Android Keystore / armazenamento local do navegador) e apenas como hash SHA-256 no servidor.
- **Tráfego de rede:** toda comunicação ocorre diretamente entre o aplicativo e o endereço HTTPS do servidor configurado pelo usuário (via Tailscale, Headscale com domínio próprio ou LAN HTTPS com pinagem SHA-256 no mobile).
- **Inteligência Artificial local (Ollama):** quando ativada pelo usuário, a busca semântica e o Q&A sobre notas executam exclusivamente contra a instância local do Ollama configurada no próprio servidor do usuário, sem envio de notas a APIs externas.
- **Modo Demonstração (`DEMO_MODE`):** opera 100% offline com notas de exemplo locais, sem chamadas ao Hub.

## Permissões do Dispositivo

- **Câmera:** usada exclusivamente para ler o QR Code de Pareamento v2 com o seu servidor.
- **Armazenamento / Anexos:** usado apenas quando o usuário escolhe anexar imagens ou documentos a uma nota.
- **Rede local:** usado para sincronização delta automática com o servidor escolhido pelo usuário.

## Contato e Código-Fonte

Código-fonte completo, auditoria e suporte: <https://github.com/BarretoDiego/caderno>
Licença: GNU AGPL-3.0-or-later (`LICENSE`).
