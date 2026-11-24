import { CameraView, useCameraPermissions } from "expo-camera";
import { getRandomBytes } from "expo-crypto";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform, Text, View } from "react-native";
import { pairDevice, type PairSession } from "../../../server/src/pairing-client";
import { parseHubRoute, parseInvite } from "../../../server/src/pairing-routes";
import { mobileHub } from "../services/hub";
import { computeVerificationCodeMobile, formatVerificationCode } from "../services/pairing";
import type { Palette } from "../theme";
import { Button, Field } from "./controls";

export function Onboarding({ palette, initialInvite, onConnected, onDemo }: {
  palette: Palette;
  initialInvite: string;
  onConnected: (session: PairSession) => Promise<void>;
  onDemo: () => Promise<void>;
}) {
  const [invite, setInvite] = useState(initialInvite);
  const [scan, setScan] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [advanced, setAdvanced] = useState(false);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [device, setDevice] = useState(Platform.OS === "ios" ? "Caderno iOS" : "Caderno Android");
  const [code, setCode] = useState("");
  const [serverName, setServerName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => { if (initialInvite) setInvite(initialInvite); }, [initialInvite]);
  useEffect(() => () => operation.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError("");
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      operation.current = null;
      setBusy(false);
      setCode("");
    }
  }

  async function pair(raw: string, signal: AbortSignal) {
    const payload = parseInvite(raw);
    setServerName(payload.name);
    const nonce = [...getRandomBytes(8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    await pairDevice({
      invite: payload, device: device.trim() || "Caderno mobile", platform: Platform.OS, nonce,
      expectedCode: computeVerificationCodeMobile(payload.pair, nonce),
      connect: (origin, pin) => mobileHub(origin, pin).request,
      signal, onCode: setCode, persist: onConnected,
    });
  }

  async function openScanner() {
    const result = permission?.granted ? permission : await requestPermission();
    if (result.granted) {
      setError("");
      setScan(true);
    } else {
      setError("Permita o acesso à câmera nos ajustes ou cole o link de convite.");
    }
  }

  return <View style={{ gap: 14 }}>
    <Text style={{ color: palette.muted, fontSize: 16 }}>Conecte ao seu Hub com um convite de pareamento.</Text>
    {scan ? <>
      <CameraView style={{ height: 280 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
        onBarcodeScanned={({ data }) => {
          if (operation.current) return;
          setScan(false);
          setInvite(data);
          void run((signal) => pair(data, signal));
        }} />
      <Button palette={palette} onPress={() => setScan(false)}>Fechar câmera</Button>
    </> : <Button primary palette={palette} disabled={busy} onPress={() => void openScanner()}>Ler QR Code</Button>}
    <Field palette={palette} accessibilityLabel="Link de convite" placeholder="Link de convite" value={invite}
      autoCapitalize="none" autoCorrect={false} editable={!busy} onChangeText={setInvite} />
    <Button palette={palette} disabled={busy || !invite.trim()} onPress={() => void run((signal) => pair(invite, signal))}>
      Conectar pelo link
    </Button>
    {!!code && <View style={{ padding: 16, gap: 6, backgroundColor: palette.accentSoft, borderRadius: 8 }}>
      <Text selectable style={{ fontSize: 32, color: palette.text, fontVariant: ["tabular-nums"] }}>
        {formatVerificationCode(code)}
      </Text>
      <Text style={{ color: palette.text }}>Confira o código em {serverName} e aprove o aparelho.</Text>
    </View>}
    {busy && <Button palette={palette} onPress={() => operation.current?.abort()}>Cancelar conexão</Button>}
    <Button palette={palette} onPress={() => setAdvanced((current) => !current)}>Avançado {advanced ? "▴" : "▾"}</Button>
    {advanced && <>
      <Field palette={palette} accessibilityLabel="Nome do aparelho" placeholder="Nome do aparelho" value={device}
        onChangeText={setDevice} editable={!busy} />
      <Field palette={palette} accessibilityLabel="URL HTTPS" placeholder="https://caderno.exemplo.com" value={url}
        autoCapitalize="none" autoCorrect={false} onChangeText={setUrl} editable={!busy} />
      <Field palette={palette} accessibilityLabel="Token do aparelho" placeholder="Token do aparelho" value={token}
        secureTextEntry autoCapitalize="none" onChangeText={setToken} editable={!busy} />
      <Field palette={palette} accessibilityLabel="Fingerprint para LAN" placeholder="Fingerprint TLS para LAN"
        value={fingerprint} autoCapitalize="none" autoCorrect={false} onChangeText={setFingerprint} editable={!busy} />
      <Button palette={palette} disabled={busy || !url.trim() || !token.trim()} onPress={() => void run(async (signal) => {
        const route = parseHubRoute(url);
        const pin = route.requiresFingerprint ? fingerprint.trim().toLowerCase() : undefined;
        const candidate = token.trim();
        if (!/^[a-f\d]{64}$/i.test(candidate)) throw new Error("Informe o token de 64 caracteres do aparelho.");
        const info = await mobileHub(route.origin, pin, candidate).request<{
          app: string; deviceId: string; name: string; role: PairSession["role"];
        }>("/v1/pair");
        if (signal.aborted) return;
        if (info.app !== "caderno") throw new Error("O servidor indicado não é um Hub Caderno.");
        await onConnected({ serverUrl: route.origin, serverName: info.name, deviceId: info.deviceId,
          role: info.role, token: candidate, fingerprint: pin });
      })}>Conectar com token</Button>
    </>}
    {!!error && <Text accessibilityRole="alert" style={{ color: palette.danger }}>{error}</Text>}
    <Button palette={palette} disabled={busy} onPress={() => void run(onDemo)}>Experimentar demonstração offline</Button>
    <Button palette={palette} onPress={() => void Linking.openURL("https://github.com/BarretoDiego/caderno")}>
      Código-fonte e licenças
    </Button>
  </View>;
}
