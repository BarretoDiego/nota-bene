import { ChevronDown, ChevronRight, QrCode, ShieldCheck, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  computeVerificationCodeWeb,
  formatCode,
  generateNonceHex,
  parsePairingUri,
  parseHubRoute,
  webPairRequest,
} from "../lib/pairing";
import { pairDevice } from "../../../server/src/pairing-client";
import type { ConnectionSession } from "../types";

interface Props {
  onConnected: (session: ConnectionSession) => void;
  onStartDemo: () => void;
}

export function PairingOnboarding({ onConnected, onStartDemo }: Props) {
  const [uriInput, setUriInput] = useState("");
  const [deviceName, setDeviceName] = useState("Caderno Web");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [verificationCode, setVerificationCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pairing = useRef<AbortController | null>(null);
  useEffect(() => () => pairing.current?.abort(), []);

  const isLocalOrigin =
    typeof window !== "undefined" &&
    (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost");

  async function handlePairWithUri() {
    setErrorMsg(null);
    setStatusMsg(null);
    setVerificationCode(null);
    setBusy(true);

    try {
      const payload = parsePairingUri(uriInput);
      const controller = new AbortController();
      pairing.current = controller;
      const nonce = generateNonceHex();
      await pairDevice({
        invite: payload,
        device: deviceName.trim() || "Caderno Web",
        platform: "web",
        nonce,
        expectedCode: await computeVerificationCodeWeb(payload.pair, nonce),
        connect: (origin, fp) => webPairRequest(origin, fp),
        onCode: (code) => {
          setVerificationCode(code);
          setStatusMsg(`Confirme o código em "${payload.name}" e aprove o aparelho.`);
        },
        signal: controller.signal,
        persist: (session) => onConnected({ ...session, mode: "server" }),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLocalBootstrap() {
    setErrorMsg(null);
    setBusy(true);
    try {
      const res = await fetch("/v1/admin/bootstrap-local", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device: deviceName.trim() || "Navegador Local", platform: "web" }),
      });
      if (!res.ok) throw new Error("Hub local não encontrado em 127.0.0.1:4530");
      const data = (await res.json()) as {
        token: string;
        device: { id: string; role: "owner" | "friend" };
      };
      onConnected({
        mode: "server",
        serverUrl: "",
        serverName: "Caderno Hub (Local)",
        token: data.token,
        deviceId: data.device.id,
        role: data.device.role,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleManualConnect() {
    setErrorMsg(null);
    setBusy(true);
    try {
      const route = parseHubRoute(manualUrl, isLocalOrigin);
      if (route.requiresFingerprint) throw new Error("Use o app mobile para parear com um fingerprint TLS.");
      const cleanUrl = route.origin;
      if (!manualToken.trim()) {
        throw new Error("Informe a URL do servidor e o token do aparelho.");
      }
      const res = await fetch(`${cleanUrl}/v1/pair`, {
        headers: { Authorization: `Bearer ${manualToken.trim()}` },
        redirect: "error",
      });
      if (!res.ok) throw new Error(`Falha ao validar token (HTTP ${res.status})`);
      const info = (await res.json()) as {
        name: string;
        deviceId: string;
        role: "owner" | "friend";
      };
      onConnected({
        mode: "server",
        serverUrl: cleanUrl,
        serverName: info.name,
        token: manualToken.trim(),
        deviceId: info.deviceId,
        role: info.role,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-wrap">
      <div className="onboarding-card">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div className="brand-mark" style={{ width: 38, height: 38, fontSize: "1.1rem" }}>
            C
          </div>
          <div>
            <h1>Caderno</h1>
            <div style={{ fontSize: "0.86rem", color: "var(--text-muted)" }}>
              Notas Markdown, tarefas e segundo cérebro local-first
            </div>
          </div>
        </div>

        <div className="field">
          <label htmlFor="pair-uri">Parear com QR Code ou Link de Convite (Pareamento v2)</label>
          <input
            id="pair-uri"
            placeholder="caderno://pair?v=2&name=...&pair=...&url=https://..."
            value={uriInput}
            onChange={(e) => setUriInput(e.target.value)}
            disabled={busy}
          />
        </div>

        <div className="field">
          <label htmlFor="device-name">Nome deste aparelho</label>
          <input
            id="device-name"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            disabled={busy}
          />
        </div>

        {verificationCode && (
          <div className="verify-code-box">
            <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: 4 }}>
              Código de confirmação HMAC-SHA256
            </div>
            <div className="verify-code-digits">{formatCode(verificationCode)}</div>
          </div>
        )}

        {statusMsg && (
          <div style={{ fontSize: "0.85rem", color: "var(--accent)", fontWeight: 500 }}>
            {statusMsg}
          </div>
        )}

        {errorMsg && (
          <div
            style={{
              fontSize: "0.85rem",
              color: "var(--danger)",
              background: "var(--danger-soft)",
              padding: "9px 12px",
              borderRadius: 9,
            }}
          >
            {errorMsg}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
          <button
            className="btn primary"
            onClick={handlePairWithUri}
            disabled={busy || !uriInput.trim()}
          >
            <QrCode size={16} />
            {busy ? "Pareando..." : "Parear com Link / QR v2"}
          </button>

          {isLocalOrigin && (
            <button className="btn" onClick={handleLocalBootstrap} disabled={busy}>
              <ShieldCheck size={16} />
              Conectar ao Hub Local (127.0.0.1)
            </button>
          )}

          <button className="btn" onClick={onStartDemo} disabled={busy}>
            <Sparkles size={16} />
            Experimentar Modo Demonstração (Offline)
          </button>
        </div>

        <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <button
            type="button"
            className="advanced-toggle"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            Avançado (URL manual e token)
          </button>

          {showAdvanced && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
              <div className="field">
                <label htmlFor="manual-url">URL HTTPS do servidor</label>
                <input
                  id="manual-url"
                  placeholder="https://caderno.mesh.example.com:8530"
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="manual-token">Token exclusivo do aparelho</label>
                <input
                  id="manual-token"
                  type="password"
                  placeholder="64 caracteres hex"
                  value={manualToken}
                  onChange={(e) => setManualToken(e.target.value)}
                />
              </div>
              <button className="btn" onClick={handleManualConnect} disabled={busy}>
                Conectar manualmente
              </button>
            </div>
          )}
        </div>

        <div style={{ fontSize: "0.75rem", color: "var(--text-soft)", textAlign: "center" }}>
          Software Livre · GNU AGPL-3.0-or-later · Zero telemetria
        </div>
      </div>
    </div>
  );
}
