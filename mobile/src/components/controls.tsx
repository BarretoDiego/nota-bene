import type { ReactNode } from "react";
import { Pressable, Text, TextInput, type TextInputProps } from "react-native";
import type { Palette } from "../theme";

export function Button({ children, onPress, palette, primary = false, disabled = false }: {
  children: ReactNode; onPress: () => void; palette: Palette; primary?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({
      minHeight: 44, paddingHorizontal: 14, paddingVertical: 10, justifyContent: "center",
      borderRadius: 8, borderCurve: "continuous", borderWidth: 1,
      borderColor: primary ? palette.accent : palette.border,
      backgroundColor: primary ? palette.accent : palette.surface,
      opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
    })}>
    <Text style={{ color: primary ? palette.accentText : palette.text, fontWeight: "600" }}>{children}</Text>
  </Pressable>;
}

export function Field({ palette, style, ...props }: TextInputProps & { palette: Palette }) {
  return <TextInput {...props} placeholderTextColor={palette.muted}
    style={[{ minHeight: 48, padding: 12, borderWidth: 1, borderRadius: 8,
      borderColor: palette.border, color: palette.text, backgroundColor: palette.surface, fontSize: 16 }, style]} />;
}
