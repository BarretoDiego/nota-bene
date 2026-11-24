import "react-native-url-polyfill/auto";
import * as SecureStore from "expo-secure-store";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Linking, Platform, ScrollView, Text, useColorScheme, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Notes } from "./src/components/notes";
import { Onboarding } from "./src/components/onboarding";
import { PALETTES, type ThemeMode } from "./src/theme";
import type { LocalSession } from "./src/services/use-notes";

const SESSION_KEY = "caderno.session";
const demoBuild = process.env.EXPO_PUBLIC_DEMO_MODE === "1";

export default function App() {
  return <SafeAreaProvider><Caderno /></SafeAreaProvider>;
}

function Caderno() {
  const systemTheme = useColorScheme();
  const [selectedTheme, setTheme] = useState<ThemeMode | null>(null);
  const theme = selectedTheme ?? (systemTheme === "dark" ? "ink" : "paper");
  const palette = PALETTES[theme];
  const [session, setSession] = useState<LocalSession | null | undefined>(demoBuild ? "demo" : undefined);
  const [invite, setInvite] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const handleLink = (url: string | null) => {
      if (url?.startsWith("caderno://pair?")) setInvite(url);
    };
    void Linking.getInitialURL().then(handleLink);
    const subscription = Linking.addEventListener("url", ({ url }) => handleLink(url));
    if (!demoBuild) void SecureStore.getItemAsync(SESSION_KEY).then((value) => {
      setSession(value ? JSON.parse(value) as LocalSession : null);
    }).catch(() => {
      setError("Não foi possível restaurar a sessão. Você pode parear novamente.");
      setSession(null);
    });
    return () => subscription.remove();
  }, []);

  async function activate(next: LocalSession | null) {
    if (!demoBuild) {
      if (next) await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(next));
      else await SecureStore.deleteItemAsync(SESSION_KEY);
    }
    setError("");
    setInvite("");
    setSession(next);
  }

  return <SafeAreaView style={{ flex: 1, backgroundColor: palette.bg }}>
    <StatusBar style={theme === "ink" ? "light" : "dark"} />
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      {session ? <Notes key={session === "demo" ? "demo" : `${session.serverUrl}/${session.deviceId}`} session={session} palette={palette}
        theme={theme} onTheme={() => setTheme(theme === "ink" ? "paper" : "ink")}
        onDisconnect={() => activate(null)} />
        : <ScrollView keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ width: "100%", maxWidth: 540, alignSelf: "center", padding: 24, gap: 20 }}>
          <View>
            <Text style={{ color: palette.accent, fontSize: 15, letterSpacing: 2, fontWeight: "600" }}>CADERNO</Text>
            <Text accessibilityRole="header" style={{ color: palette.text, fontSize: 38, fontFamily: "serif" }}>
              Suas notas, à mão
            </Text>
          </View>
          {!!error && <Text accessibilityRole="alert" style={{ color: palette.danger }}>{error}</Text>}
          {session === undefined ? <Text style={{ color: palette.muted }}>Abrindo Caderno…</Text> :
            <Onboarding palette={palette} initialInvite={invite} onConnected={activate} onDemo={() => activate("demo")} />}
        </ScrollView>}
    </KeyboardAvoidingView>
  </SafeAreaView>;
}
