#!/usr/bin/env bash
set -euo pipefail

if [[ $# -gt 1 || (${1-} != "" && ${1-} != "--print-url") ]]; then
  printf 'Uso: %s [--print-url]\n' "$0" >&2
  exit 2
fi

status=$(tailscale status --json)
hostname=$(jq -er '
  (.CurrentTailnet.MagicDNSSuffix // .MagicDNSSuffix // "" | ascii_downcase | sub("\\.$"; "")) as $suffix
  | select(.BackendState == "Running" and .CurrentTailnet.MagicDNSEnabled != false and ($suffix | length) > 0)
  | (.Self.DNSName // ((.Self.HostName // "") + "." + $suffix) | ascii_downcase | sub("\\.$"; ""))
  | select(test("^[a-z0-9-]+(\\.[a-z0-9-]+)+$") and endswith("." + $suffix))
' <<< "$status") || {
  printf 'Conecte o nó e habilite o MagicDNS antes de configurar a URL do Caderno.\n' >&2
  exit 1
}
if [[ ${1-} == "--print-url" ]]; then
  printf 'https://%s:8530\n' "$hostname"
else
  tailscale serve --bg --https=8530 http://127.0.0.1:4530
fi
