import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModeToggle } from "../src/components/ModeToggle";
import { ThemeProvider } from "../src/ui-kit/components/theme";

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  // Node's experimental localStorage shadows jsdom's and is unavailable without --localstorage-file.
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.className = "";
});

function renderToggle(storageKey: string) {
  return render(
    <ThemeProvider defaultTheme="aurora" defaultMode="light" storageKey={storageKey}>
      <ModeToggle />
    </ThemeProvider>,
  );
}

describe("mode toggle", () => {
  it("switches the document between light and dark and persists the choice", async () => {
    const user = userEvent.setup();
    renderToggle("mode-toggle-test");

    await screen.findByRole("button", { name: "Switch to dark mode" });
    expect(document.documentElement.classList.contains("light")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Switch to dark mode" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();
    expect(store.get("mode-toggle-test")).toContain('"mode":"dark"');

    await user.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("starts from the stored mode", async () => {
    store.set("mode-toggle-stored", JSON.stringify({ theme: "aurora", mode: "dark" }));
    renderToggle("mode-toggle-stored");

    expect(await screen.findByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });
});
