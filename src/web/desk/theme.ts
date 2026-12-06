export type ThemeMode = "system" | "light" | "dark";

const THEME_STORAGE_KEY = "mini-grokbot.theme-mode";

export function readStoredThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return "system";
}

export function resolveTheme(mode: ThemeMode): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  document.documentElement.dataset.theme = resolveTheme(mode);
  document.documentElement.dataset.themeMode = mode;
}

export function initThemeSystem(): () => void {
  const apply = () => {
    const mode = readStoredThemeMode();
    document.documentElement.dataset.theme = resolveTheme(mode);
    document.documentElement.dataset.themeMode = mode;
  };
  apply();
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const onMediaChange = () => {
    if (readStoredThemeMode() === "system") apply();
  };
  media.addEventListener("change", onMediaChange);
  return () => media.removeEventListener("change", onMediaChange);
}
