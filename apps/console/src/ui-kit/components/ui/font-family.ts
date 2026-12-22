import { TEXT } from "../../../constants";

export type FontCategory = "sans" | "serif" | "mono";

export type FontOption = {
  id: string;
  label: string;
  /** CSS font-family stack applied to `--font-sans` (or `--font-mono`). */
  stack: string;
  category: FontCategory;
  /** Google Fonts family name. Loaded on demand when applying or previewing. */
  google?: string;
};

function googleFamily(name: string, fallback: string): Pick<FontOption, "stack" | "google"> {
  return {
    google: name,
    stack: `"${name}", ${fallback}`,
  };
}

export const DEFAULT_FONTS: readonly FontOption[] = [
  {
    id: "sans",
    label: TEXT.uiKit.fontLabels.systemSans,
    stack:
      'ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"',
    category: "sans",
  },
  {
    id: "inter",
    label: TEXT.uiKit.fontLabels.inter,
    category: "sans",
    // Bundled via @fontsource/inter — do not fetch Google Fonts on the default path.
    stack: "Inter, ui-sans-serif, system-ui, sans-serif",
  },
  {
    id: "geist",
    label: TEXT.uiKit.fontLabels.geist,
    category: "sans",
    ...googleFamily("Geist", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "plus-jakarta",
    label: TEXT.uiKit.fontLabels.plusJakarta,
    category: "sans",
    ...googleFamily("Plus Jakarta Sans", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "dm-sans",
    label: TEXT.uiKit.fontLabels.dmSans,
    category: "sans",
    ...googleFamily("DM Sans", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "outfit",
    label: TEXT.uiKit.fontLabels.outfit,
    category: "sans",
    ...googleFamily("Outfit", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "manrope",
    label: TEXT.uiKit.fontLabels.manrope,
    category: "sans",
    ...googleFamily("Manrope", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "figtree",
    label: TEXT.uiKit.fontLabels.figtree,
    category: "sans",
    ...googleFamily("Figtree", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "instrument-sans",
    label: TEXT.uiKit.fontLabels.instrumentSans,
    category: "sans",
    ...googleFamily("Instrument Sans", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "space-grotesk",
    label: TEXT.uiKit.fontLabels.spaceGrotesk,
    category: "sans",
    ...googleFamily("Space Grotesk", "ui-sans-serif, system-ui, sans-serif"),
  },
  {
    id: "arial",
    label: TEXT.uiKit.fontLabels.arial,
    stack: "Arial, Helvetica, sans-serif",
    category: "sans",
  },
  {
    id: "helvetica",
    label: TEXT.uiKit.fontLabels.helvetica,
    stack: "Helvetica, Arial, sans-serif",
    category: "sans",
  },
  {
    id: "verdana",
    label: TEXT.uiKit.fontLabels.verdana,
    stack: "Verdana, Geneva, sans-serif",
    category: "sans",
  },
  {
    id: "trebuchet",
    label: TEXT.uiKit.fontLabels.trebuchet,
    stack: '"Trebuchet MS", Tahoma, sans-serif',
    category: "sans",
  },
  {
    id: "serif",
    label: TEXT.uiKit.fontLabels.systemSerif,
    stack: 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
    category: "serif",
  },
  {
    id: "source-serif",
    label: TEXT.uiKit.fontLabels.sourceSerif,
    category: "serif",
    ...googleFamily("Source Serif 4", "Georgia, serif"),
  },
  {
    id: "newsreader",
    label: TEXT.uiKit.fontLabels.newsreader,
    category: "serif",
    ...googleFamily("Newsreader", "Georgia, serif"),
  },
  {
    id: "instrument-serif",
    label: TEXT.uiKit.fontLabels.instrumentSerif,
    category: "serif",
    ...googleFamily("Instrument Serif", "Georgia, serif"),
  },
  {
    id: "fraunces",
    label: TEXT.uiKit.fontLabels.fraunces,
    category: "serif",
    ...googleFamily("Fraunces", "Georgia, serif"),
  },
  {
    id: "lora",
    label: TEXT.uiKit.fontLabels.lora,
    category: "serif",
    ...googleFamily("Lora", "Georgia, serif"),
  },
  {
    id: "playfair",
    label: TEXT.uiKit.fontLabels.playfair,
    category: "serif",
    ...googleFamily("Playfair Display", "Georgia, serif"),
  },
  {
    id: "georgia",
    label: TEXT.uiKit.fontLabels.georgia,
    stack: 'Georgia, "Times New Roman", Times, serif',
    category: "serif",
  },
  {
    id: "palatino",
    label: TEXT.uiKit.fontLabels.palatino,
    stack: 'Palatino, "Palatino Linotype", "Book Antiqua", serif',
    category: "serif",
  },
  {
    id: "times",
    label: TEXT.uiKit.fontLabels.times,
    stack: '"Times New Roman", Times, serif',
    category: "serif",
  },
  {
    id: "mono",
    label: TEXT.uiKit.fontLabels.systemMono,
    stack: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
    category: "mono",
  },
  {
    id: "geist-mono",
    label: TEXT.uiKit.fontLabels.geistMono,
    category: "mono",
    ...googleFamily("Geist Mono", "ui-monospace, monospace"),
  },
  {
    id: "jetbrains-mono",
    label: TEXT.uiKit.fontLabels.jetbrainsMono,
    category: "mono",
    ...googleFamily("JetBrains Mono", "ui-monospace, monospace"),
  },
  {
    id: "ibm-plex-mono",
    label: TEXT.uiKit.fontLabels.ibmPlexMono,
    category: "mono",
    ...googleFamily("IBM Plex Mono", "ui-monospace, monospace"),
  },
  {
    id: "fira-code",
    label: TEXT.uiKit.fontLabels.firaCode,
    category: "mono",
    ...googleFamily("Fira Code", "ui-monospace, monospace"),
  },
  {
    id: "source-code-pro",
    label: TEXT.uiKit.fontLabels.sourceCodePro,
    category: "mono",
    ...googleFamily("Source Code Pro", "ui-monospace, monospace"),
  },
  {
    id: "courier",
    label: TEXT.uiKit.fontLabels.courier,
    stack: '"Courier New", Courier, monospace',
    category: "mono",
  },
] as const;

const GOOGLE_FONTS_LINK_ID = "intelli-font-picker-google";

export function googleFontsHref(
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): string | null {
  const families = [
    ...new Set(
      fonts
        .map((font) => font.google)
        .filter((name): name is string => Boolean(name)),
    ),
  ];
  if (families.length === 0) {
    return null;
  }
  const query = families
    .map((name) => {
      const family = name.replace(/ /g, "+");
      return `family=${family}:wght@400;500;600;700`;
    })
    .join("&");
  return `https://fonts.googleapis.com/css2?${query}&display=swap`;
}

export function ensureGoogleFontsLoaded(
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): void {
  if (typeof document === "undefined") {
    return;
  }
  const href = googleFontsHref(fonts);
  if (!href) {
    return;
  }
  const existing = document.getElementById(GOOGLE_FONTS_LINK_ID);
  if (existing instanceof HTMLLinkElement) {
    if (existing.href !== href) {
      existing.href = href;
    }
    return;
  }
  const link = document.createElement("link");
  link.id = GOOGLE_FONTS_LINK_ID;
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

export const DEFAULT_FONT_ID = "inter";

export function findFontOption(
  id: string,
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): FontOption | undefined {
  return fonts.find((font) => font.id === id);
}

export function fallbackFontId(
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): string {
  if (findFontOption(DEFAULT_FONT_ID, fonts)) {
    return DEFAULT_FONT_ID;
  }
  return fonts[0]?.id ?? DEFAULT_FONT_ID;
}

export function resolveFontId(
  id: string | null | undefined,
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): string {
  if (id && findFontOption(id, fonts)) {
    return id;
  }
  return fallbackFontId(fonts);
}

export function applyDocumentFont(font: FontOption): void {
  if (typeof document === "undefined") {
    return;
  }
  if (font.google) {
    ensureGoogleFontsLoaded([font]);
  } else {
    document.getElementById(GOOGLE_FONTS_LINK_ID)?.remove();
  }
  const root = document.documentElement;
  root.style.setProperty("--font-sans", font.stack);
  if (font.category === "mono") {
    root.style.setProperty("--font-mono", font.stack);
  } else {
    root.style.removeProperty("--font-mono");
  }
  root.setAttribute("data-font", font.id);
}

export function readDocumentFontId(
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): string {
  if (typeof document === "undefined") {
    return fallbackFontId(fonts);
  }
  return resolveFontId(
    document.documentElement.getAttribute("data-font"),
    fonts,
  );
}

export function persistFontId(storageKey: string, id: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(storageKey, id);
  } catch {
    /* private mode / quota */
  }
}

export function readPersistedFontId(storageKey: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export const FONT_STORAGE_KEY = "intelli-font";

export function applyPersistedDocumentFont(
  storageKey: string = FONT_STORAGE_KEY,
  fonts: readonly FontOption[] = DEFAULT_FONTS,
): string {
  const id = resolveFontId(readPersistedFontId(storageKey), fonts);
  const font = findFontOption(id, fonts);
  if (font) {
    applyDocumentFont(font);
  }
  return id;
}
