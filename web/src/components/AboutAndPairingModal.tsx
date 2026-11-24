import { Check, QrCode, Share2, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { CadernoApiClient } from "../lib/syncClient";
import type { ConnectionSession, Note, NoteShare, PairedDevice, PendingPairClaim } from "../types";

interface Props {
  tab: "about" | "pairing" | "share";
  session: ConnectionSession;
  api: CadernoApiClient | null;
  activeNote?: Note | null;
  onClose: () => void;
  onDisconnect: () => void;
}

export function AboutAndPairingModal({
  tab,
  session,
  api,
  activeNote,
  onClose,
  onDisconnect,
}: Props) {
  const [qrUrlInput, setQrUrlInput] = useState("");
  const [qrResult, setQrResult] = useState<{
    secret: string;
    uri: string | null;
    qrDataUrl: string | null;
  } | null>(null);
  const [pending, setPending] = useState<PendingPairClaim[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [shares, setShares] = useState<NoteShare[]>([]);
  const [selectedFriend, setSelectedFriend] = useState("");
  const [sharePerm, setSharePerm] = useState<"read" | "write">("read");
  const [feedback, setFeedback] = useState<string | null>(null);

  async function refreshAdminData() {
    if (!api || session.mode !== "server" || session.role !== "owner") return;
    try {
      const [p, d, s] = await Promise.all([
        api.listPendingClaims(),
        api.listDevices(),
        api.listShares(),
      ]);
      setPending(p.pending);
      setDevices(d.devices);
      setShares(s.shares);
      const firstFriend = d.devices.find((x) => x.role === "friend");
      if (firstFriend && !selectedFriend) setSelectedFriend(firstFriend.id);
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    if (tab === "pairing" || tab === "share") {
      void refreshAdminData();
    }
  }, [tab]);

  async function handleGenerateQr() {
    if (!api) return;
    setFeedback(null);
    try {
      const urls = qrUrlInput
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      const res = await api.createPairSecret(urls.length ? urls : undefined);
      setQrResult(res);
      await refreshAdminData();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleApprove(requestId: string, role: "owner" | "friend") {
    if (!api) return;
    await api.approveClaim(requestId, role);
    setFeedback(`Dispositivo aprovado como ${role === "owner" ? "Dono" : "Amigo"}.`);
    await refreshAdminData();
  }

  async function handleCreateShare() {
    if (!api || !activeNote || !selectedFriend) return;
    await api.createShare({
      resourceType: "note",
      resourceId: activeNote.id,
      friendDeviceId: selectedFriend,
      permission: sharePerm,
    });
    setFeedback("Nota compartilhada com o amigo pela Tailscale!");
    await refreshAdminData();
  }

  const friendDevices = devices.filter((d) => d.role === "friend");

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h2 className="section-heading" style={{ margin: 0 }}>
            {tab === "about" && "Sobre o Caderno & Licenças"}
            {tab === "pairing" && "Pareamento v2 & Aparelhos"}
            {tab === "share" && "Compartilhar Nota pela Tailscale"}
          </h2>
          <button className="btn ghost sm" onClick={onClose} aria-label="Fechar">
            <X size={16} />
          </button>
        </div>

        {tab === "about" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: "0.9rem" }}>
            <p style={{ margin: 0, lineHeight: 1.6 }}>
              <strong>Caderno v0.1.0</strong> — Notas Markdown, tarefas e segundo cérebro
              local-first da <strong>Barreto Personal Suite</strong>, integrado à{" "}
              <strong>Tailscale</strong>, ao <strong>Dita</strong> e ao <strong>Ollama</strong>.
            </p>
            <div
              style={{
                padding: 12,
                borderRadius: 10,
                background: "var(--bg-subtle)",
                fontSize: "0.84rem",
                lineHeight: 1.55,
              }}
            >
              <div>
                <strong>Licença:</strong> GNU Affero General Public License v3.0 ou posterior
                (AGPL-3.0-or-later)
              </div>
              <div>
                <strong>Autoria e Atribuição:</strong> Copyright © 2026 Diego Barreto (
                <a
                  href="https://github.com/BarretoDiego/caderno"
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--accent)" }}
                >
                  github.com/BarretoDiego/caderno
                </a>
                )
              </div>
              <div>
                <strong>Privacidade:</strong> 100% gratuito, sem anúncios, sem telemetria. Seus
                arquivos Markdown e consultas ao Ollama permanecem no seu servidor privado.
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6 }}>
              <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
                Modo atual: {session.mode === "demo" ? "Demonstração Offline" : session.serverName}
              </span>
              <button className="btn danger sm" onClick={onDisconnect}>
                Trocar Servidor / Desconectar
              </button>
            </div>
          </div>
        )}

        {tab === "pairing" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {session.mode === "demo" ? (
              <div style={{ fontSize: "0.88rem", color: "var(--text-muted)" }}>
                Você está no <strong>Modo Demonstração</strong>. Conecte-se ao seu Caderno Hub para
                gerar QR Codes de Pareamento v2 e gerenciar dispositivos.
              </div>
            ) : (
              <>
                <div className="field">
                  <label>URL HTTPS do Hub para o convite</label>
                  <input
                    placeholder="https://caderno.mesh.example.com:8530"
                    value={qrUrlInput}
                    onChange={(e) => setQrUrlInput(e.target.value)}
                  />
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn primary sm" onClick={handleGenerateQr}>
                    <QrCode size={15} /> Gerar Segredo & QR v2 (10 min)
                  </button>
                  <button className="btn sm" onClick={refreshAdminData}>
                    Atualizar Pendentes
                  </button>
                </div>

                {qrResult && (
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 12,
                      background: "var(--bg-subtle)",
                      textAlign: "center",
                    }}
                  >
                    {qrResult.qrDataUrl && (
                      <img
                        src={qrResult.qrDataUrl}
                        alt="QR Code Pareamento v2"
                        style={{ width: 200, height: 200, borderRadius: 8 }}
                      />
                    )}
                    <div
                      style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: "0.75rem",
                        wordBreak: "break-all",
                        marginTop: 8,
                      }}
                    >
                      {qrResult.uri || `Segredo efêmero: ${qrResult.secret}`}
                    </div>
                  </div>
                )}

                {pending.length > 0 && (
                  <div>
                    <div className="nav-section-label">Solicitações Pendentes</div>
                    {pending.map((p) => (
                      <div key={p.requestId} className="task-row" style={{ marginBottom: 8 }}>
                        <div>
                          <div style={{ fontWeight: 600 }}>{p.device}</div>
                          <div style={{ fontFamily: "var(--font-mono)", color: "var(--accent)" }}>
                            Código: {p.formattedCode}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            className="btn primary sm"
                            onClick={() => handleApprove(p.requestId, "owner")}
                          >
                            <Check size={14} /> Dono
                          </button>
                          <button
                            className="btn sm"
                            onClick={() => handleApprove(p.requestId, "friend")}
                          >
                            Amigo
                          </button>
                          <button
                            className="btn danger sm"
                            onClick={() => api?.denyClaim(p.requestId).then(refreshAdminData)}
                          >
                            Recusar
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div>
                  <div className="nav-section-label">Aparelhos Pareados ({devices.length})</div>
                  {devices.map((d) => (
                    <div key={d.id} className="task-row" style={{ marginBottom: 6 }}>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: "0.88rem" }}>
                          {d.name}{" "}
                          <span className="badge accent">{d.role === "owner" ? "Dono" : "Amigo"}</span>
                        </div>
                        <div style={{ fontSize: "0.75rem", color: "var(--text-soft)" }}>
                          {d.platform || "dispositivo"} · {d.id}
                        </div>
                      </div>
                      {d.id !== session.deviceId && (
                        <button
                          className="btn danger sm"
                          onClick={() => api?.revokeDevice(d.id).then(refreshAdminData)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {tab === "share" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {session.mode === "demo" || !activeNote ? (
              <div style={{ fontSize: "0.88rem", color: "var(--text-muted)" }}>
                Conecte-se ao Caderno Hub como Dono e selecione uma nota para compartilhar com
                amigos via Tailscale Sharing (porta 8530).
              </div>
            ) : (
              <>
                <div style={{ fontSize: "0.88rem" }}>
                  Nota: <strong>{activeNote.title}</strong>
                </div>
                {friendDevices.length === 0 ? (
                  <div style={{ fontSize: "0.84rem", color: "var(--text-muted)" }}>
                    Nenhum aparelho com papel <strong>Amigo</strong> pareado ainda. Gere um QR v2
                    na aba Pareamento e aprove o dispositivo do amigo como <em>Amigo</em>.
                  </div>
                ) : (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <select
                      value={selectedFriend}
                      onChange={(e) => setSelectedFriend(e.target.value)}
                      style={{ flex: 1, padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border)" }}
                    >
                      {friendDevices.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name} ({f.id})
                        </option>
                      ))}
                    </select>
                    <select
                      value={sharePerm}
                      onChange={(e) => setSharePerm(e.target.value as "read" | "write")}
                      style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border)" }}
                    >
                      <option value="read">Somente leitura</option>
                      <option value="write">Edição colaborativa</option>
                    </select>
                    <button className="btn primary sm" onClick={handleCreateShare}>
                      <Share2 size={14} /> Compartilhar
                    </button>
                  </div>
                )}

                <div>
                  <div className="nav-section-label">Compartilhamentos Ativos</div>
                  {shares
                    .filter((s) => s.resourceId === activeNote.id)
                    .map((s) => (
                      <div key={s.id} className="task-row" style={{ marginBottom: 6 }}>
                        <span style={{ fontSize: "0.84rem" }}>
                          {s.friendDeviceId} · <strong>{s.permission}</strong>
                        </span>
                        <button
                          className="btn danger sm"
                          onClick={() => api?.revokeShare(s.id).then(refreshAdminData)}
                        >
                          Revogar
                        </button>
                      </div>
                    ))}
                </div>
              </>
            )}
          </div>
        )}

        {feedback && (
          <div style={{ fontSize: "0.83rem", color: "var(--accent)", fontWeight: 500 }}>
            {feedback}
          </div>
        )}
      </div>
    </div>
  );
}
