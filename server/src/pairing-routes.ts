/** Shared by the Hub, the browser and the native client. Use a WHATWG URL parser. */
export function parseHubRoute(raw: string, allowLocalDevelopment = false) {
  const url = new URL(raw.trim());
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/i.exec(host);
  const first = mapped ? parseInt(mapped[1], 16) : 0;
  const second = mapped ? parseInt(mapped[2], 16) : 0;
  const address = mapped ? [first >> 8, first & 255, second >> 8, second & 255].join(".") : host;
  const [a, b] = /^\d+\.\d+\.\d+\.\d+$/.test(address) ? address.split(".").map(Number) : [];
  const loopback = a === 127 || host === "::1" || host === "localhost" || host.endsWith(".localhost");
  const hextet = host.includes(":") ? parseInt(host.split(":")[0], 16) : NaN;
  const requiresFingerprint = loopback || host.endsWith(".local") || a === 10 ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) ||
    (hextet >= 0xfc00 && hextet <= 0xfdff) || (hextet >= 0xfe80 && hextet <= 0xfebf);
  const localDevelopment = allowLocalDevelopment && url.protocol === "http:" &&
    (host === "127.0.0.1" || host === "localhost" || host === "::1");

  if ((!localDevelopment && url.protocol !== "https:") || !host || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Informe uma origem HTTPS do Caderno (sem caminho, credenciais ou parâmetros).");
  }

  return { origin: url.origin, requiresFingerprint: requiresFingerprint && !localDevelopment };
}

export function parseInvite(raw: string) {
  const invite = new URL(raw.trim());
  const { searchParams: params } = invite;
  const name = params.get("name")?.trim();
  const pair = params.get("pair")?.trim().toLowerCase();
  const fp = params.get("fp")?.trim().toLowerCase() || undefined;
  const urls = params.getAll("url");
  if (invite.protocol !== "caderno:" || invite.hostname !== "pair" || params.get("v") !== "2" ||
      invite.username || invite.password || invite.port || (invite.pathname && invite.pathname !== "/") ||
      invite.hash || !name || !pair || !/^[a-f\d]{32}$/.test(pair) || !urls.length) {
    throw new Error("Link de convite do Caderno inválido.");
  }
  const routes = urls.map((url) => parseHubRoute(url));
  validateFingerprint(routes.some((route) => route.requiresFingerprint), fp);
  return { name, pair, fp, routes };
}

export function validateFingerprint(required: boolean, fingerprint?: string) {
  if (fingerprint && !/^[a-f\d]{64}$/.test(fingerprint)) {
    throw new Error("Fingerprint TLS deve conter 64 caracteres hexadecimais.");
  }
  if (required && !fingerprint) {
    throw new Error("Rota LAN exige o fingerprint TLS do certificado (fp).");
  }
}
