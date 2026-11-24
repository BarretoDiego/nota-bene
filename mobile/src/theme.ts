export type ThemeMode = "paper" | "ink";

export interface Palette {
  bg: string;
  surface: string;
  subtle: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  danger: string;
  dangerSoft: string;
  success: string;
}

export const PALETTES: Record<ThemeMode, Palette> = {
  paper: {
    bg: "#FAF8F4",
    surface: "#FFFFFF",
    subtle: "#F2EEE6",
    border: "#E4DDD0",
    text: "#1F1D1A",
    muted: "#665F55",
    accent: "#B45309",
    accentSoft: "#FEF3C7",
    accentText: "#FFFFFF",
    danger: "#B91C1C",
    dangerSoft: "#FEE2E2",
    success: "#15803D",
  },
  ink: {
    bg: "#121210",
    surface: "#1B1A17",
    subtle: "#23211D",
    border: "#302D27",
    text: "#ECE7DE",
    muted: "#A69F93",
    accent: "#E59A4B",
    accentSoft: "#3A2A16",
    accentText: "#15120D",
    danger: "#F87171",
    dangerSoft: "#3B1919",
    success: "#4ADE80",
  },
};
