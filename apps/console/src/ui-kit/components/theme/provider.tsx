"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  isStorableBackgroundValue,
  NONE_BACKGROUND_VALUE,
  parseStoredBackground,
  persistBackgroundValue,
  type BackgroundPictureValue,
} from "../ui/background-picture-picker";
import { ThemeBackgroundLayer } from "./background-layer";
import { themes, type ThemeId } from "./manifest";
import { runThemeSwitch, themeSwitchOrigin, type ThemeSwitchPointer } from "./theme-switch";
import { applyPersistedDocumentFont, FONT_STORAGE_KEY } from "../ui/font-family";
import { TEXT } from "../../../constants";

export type ColorMode = "light" | "dark";

function isColorMode(value: unknown): value is ColorMode {
  return value === "light" || value === "dark";
}

interface ThemeContextValue {
  theme: ThemeId;
  mode: ColorMode;
  background: BackgroundPictureValue;
  setTheme: (theme: ThemeId) => void;
  setMode: (mode: ColorMode) => void;
  setBackground: (background: BackgroundPictureValue) => void;
  toggleMode: () => void;
  availableThemes: typeof themes;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

interface ThemeProviderProps {
  children: ReactNode;
  defaultTheme?: ThemeId;
  defaultMode?: ColorMode;
  storageKey?: string;
}

export function ThemeProvider({
  children,
  defaultTheme = "mono",
  defaultMode = "light",
  storageKey = "intelli-ui-theme",
}: ThemeProviderProps) {
  const [theme, setThemeState] = useState<ThemeId>(defaultTheme);
  const [mode, setModeState] = useState<ColorMode>(defaultMode);
  const [background, setBackgroundState] = useState<BackgroundPictureValue>(NONE_BACKGROUND_VALUE);
  const lastStoredBackground = useRef<BackgroundPictureValue>(NONE_BACKGROUND_VALUE);
  const [mounted, setMounted] = useState(false);
  const pointerRef = useRef<ThemeSwitchPointer | null>(null);
  const activeSwitch = useRef<{ finished: Promise<void>; skipTransition: () => void } | null>(null);
  const pendingMode = useRef(mode);
  if (!activeSwitch.current) pendingMode.current = mode;

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY, at: performance.now() };
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  useEffect(() => {
    const stored = localStorage.getItem(storageKey);
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as {
          theme?: ThemeId;
          mode?: ColorMode;
          background?: unknown;
        };
        if (parsed.theme && themes.some((t) => t.id === parsed.theme)) {
          setThemeState(parsed.theme);
        }
        if (isColorMode(parsed.mode)) {
          setModeState(parsed.mode);
        }
        const storedBackground = parseStoredBackground(parsed.background);
        if (storedBackground) {
          lastStoredBackground.current = storedBackground;
          setBackgroundState(storedBackground);
        }
      } catch {
        // ignore invalid storage
      }
    }
    setMounted(true);
  }, [storageKey]);

  useEffect(() => {
    if (!mounted) return;

    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.classList.toggle("dark", mode === "dark");
    root.classList.toggle("light", mode === "light");
    root.style.colorScheme = mode;

    const hasBackground = background.source !== "none";
    applyPersistedDocumentFont(FONT_STORAGE_KEY);

    if (hasBackground) {
      root.setAttribute("data-has-background", "true");
      root.setAttribute("data-background-kind", background.url ? "photo" : "preset");
    } else {
      root.removeAttribute("data-has-background");
      root.removeAttribute("data-background-kind");
    }

    if (isStorableBackgroundValue(background)) {
      lastStoredBackground.current = background;
    }
    localStorage.setItem(
      storageKey,
      JSON.stringify({ theme, mode, background: lastStoredBackground.current }),
    );
  }, [theme, mode, background, mounted, storageKey]);

  const setTheme = useCallback((newTheme: ThemeId) => {
    setThemeState(newTheme);
  }, []);

  const changeMode = useCallback((next: ColorMode) => {
    if (next === pendingMode.current) return;
    pendingMode.current = next;
    runThemeSwitch({
      next,
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      origin: themeSwitchOrigin(pointerRef.current, performance.now()),
      update: () => setModeState(next),
      active: activeSwitch,
    });
  }, []);

  const setMode = useCallback(
    (newMode: ColorMode) => {
      changeMode(newMode);
    },
    [changeMode],
  );

  const toggleMode = useCallback(() => {
    changeMode(pendingMode.current === "dark" ? "light" : "dark");
  }, [changeMode]);

  const setBackground = useCallback((next: BackgroundPictureValue) => {
    setBackgroundState(next);
    if (next.source === "custom" && next.url?.startsWith("blob:")) {
      void persistBackgroundValue(next).then((persisted) => {
        setBackgroundState((current) =>
          current.source === "custom" && current.url === next.url ? persisted : current,
        );
      });
    }
  }, []);

  const value = useMemo(
    () => ({
      theme,
      mode,
      background,
      setTheme,
      setMode,
      setBackground,
      toggleMode,
      availableThemes: themes,
    }),
    [theme, mode, background, setTheme, setMode, setBackground, toggleMode],
  );

  return (
    <ThemeContext.Provider value={value}>
      <ThemeBackgroundLayer value={background} />
      <div className="relative z-[1] min-h-svh">{children}</div>
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error(TEXT.errors.internal.missingThemeProvider);
  }
  return context;
}