import { flushSync } from "react-dom";

export type ColorModeSwitch = "light" | "dark";

const POINTER_FRESH_MS = 750;

export interface ThemeSwitchPointer {
  x: number;
  y: number;
  at: number;
}

interface ViewTransitionHandle {
  finished: Promise<void>;
  skipTransition: () => void;
}

export function applyColorMode(mode: ColorModeSwitch) {
  const root = document.documentElement;
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("light", mode === "light");
  root.style.colorScheme = mode;
}

export function themeSwitchOrigin(
  pointer: ThemeSwitchPointer | null,
  now: number,
): { x: number; y: number } {
  if (pointer && now - pointer.at <= POINTER_FRESH_MS) {
    return { x: pointer.x, y: pointer.y };
  }
  return {
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
  };
}

export function themeSwitchRadius(x: number, y: number) {
  return Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
}

function startViewTransition(update: () => void): ViewTransitionHandle | null {
  const start = document.startViewTransition?.bind(document);
  if (!start) return null;
  return start(update);
}

/**
 * Reveals the next color mode with a circle that grows from the last click.
 * Browsers without the View Transition API, and reduced-motion users, switch immediately.
 */
export function runThemeSwitch(options: {
  next: ColorModeSwitch;
  reducedMotion: boolean;
  origin: { x: number; y: number };
  update: () => void;
  active: { current: ViewTransitionHandle | null };
}) {
  const { next, reducedMotion, origin, update, active } = options;
  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    applyColorMode(next);
    flushSync(update);
  };

  if (reducedMotion) {
    commit();
    return;
  }

  const root = document.documentElement;
  const radius = themeSwitchRadius(origin.x, origin.y);
  root.style.setProperty("--theme-switch-x", `${origin.x}px`);
  root.style.setProperty("--theme-switch-y", `${origin.y}px`);
  root.style.setProperty("--theme-switch-radius", `${Math.ceil(radius)}px`);
  root.dataset.themeSwitch = next;

  const clear = (transition: ViewTransitionHandle) => {
    if (active.current === transition) active.current = null;
    if (root.dataset.themeSwitch === next) delete root.dataset.themeSwitch;
  };

  try {
    active.current?.skipTransition();
    const transition = startViewTransition(() => commit());
    if (!transition) {
      delete root.dataset.themeSwitch;
      commit();
      return;
    }
    active.current = transition;
    transition.finished.then(
      () => clear(transition),
      () => clear(transition),
    );
  } catch {
    delete root.dataset.themeSwitch;
    commit();
  }
}
