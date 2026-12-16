import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { ShowOnceModal } from "../src/components/ShowOnceModal";

const TOKEN = "ihk_live_2f8b1c4d9e0a7b6c5d4e3f2a1b0c9d8e";

// Node's experimental localStorage global shadows jsdom's on newer runtimes.
function stored(): string {
  const stores = (window as unknown as Record<string, Storage | undefined>);
  return ["localStorage", "sessionStorage"]
    .map((name) => stores[name])
    .filter((store): store is Storage => Boolean(store))
    .map((store) => JSON.stringify({ ...store }))
    .join("");
}

function Harness() {
  const [token, setToken] = useState<string | null>(TOKEN);
  return (
    <>
      <button type="button" onClick={() => setToken(TOKEN)}>
        Issue key
      </button>
      {token ? <ShowOnceModal token={token} onClose={() => setToken(null)} /> : null}
    </>
  );
}

describe("show-once modal", () => {
  it("shows the token and drops it from the DOM on close", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    expect(screen.getByRole("dialog")).toHaveTextContent(TOKEN);

    await user.click(screen.getByRole("button", { name: "I have copied it" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("never writes the token to web storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "I have copied it" }));

    expect(setItem).not.toHaveBeenCalled();
    expect(stored()).not.toContain(TOKEN);
    expect(document.cookie).not.toContain(TOKEN);
  });
});
