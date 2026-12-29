import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Combobox } from "../src/ui-kit/components/ui/combobox";

afterEach(() => {
  cleanup();
});

const options = Array.from({ length: 40 }, (_, index) => ({
  value: `vendor/model-${index}`,
  label: `Model ${index}`,
  keywords: [`vendor/model-${index}`],
}));

describe("combobox", () => {
  it("filters the list and keeps a long menu scrollable", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Combobox
        options={options}
        value=""
        placeholder="Select a model"
        searchPlaceholder="Search models"
        emptyMessage="No models match that search."
        onValueChange={onValueChange}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Select a model" }));
    const list = screen.getByRole("listbox");
    expect(list.className).toContain("max-h-56");
    expect(list.className).toContain("overflow-y-auto");
    expect(screen.getAllByRole("option")).toHaveLength(40);

    await user.type(screen.getByPlaceholderText("Search models"), "model-3");
    const visible = screen.getAllByRole("option").map((option) => option.textContent);
    expect(visible).toEqual([
      "Model 3",
      "Model 30",
      "Model 31",
      "Model 32",
      "Model 33",
      "Model 34",
      "Model 35",
      "Model 36",
      "Model 37",
      "Model 38",
      "Model 39",
    ]);

    const model3 = screen.getAllByRole("option").find((option) => option.textContent === "Model 3");
    expect(model3).toBeTruthy();
    await user.click(model3!);
    expect(onValueChange).toHaveBeenCalledWith("vendor/model-3");
  });

  it("opens upward when the list would be clipped below the field", async () => {
    const user = userEvent.setup();
    const rect = (top: number, bottom: number) =>
      ({
        top,
        bottom,
        left: 0,
        right: 200,
        width: 200,
        height: bottom - top,
        x: 0,
        y: top,
        toJSON() {
          return {};
        },
      }) as DOMRect;

    render(
      <div style={{ overflowY: "auto", height: 400 }}>
        <Combobox options={options} value="" placeholder="Select a model" />
      </div>,
    );
    const scroller = screen.getByRole("button", { name: "Select a model" }).parentElement!
      .parentElement as HTMLElement;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 400));
    vi.spyOn(screen.getByRole("button", { name: "Select a model" }).parentElement!, "getBoundingClientRect").mockReturnValue(
      rect(360, 400),
    );

    await user.click(screen.getByRole("button", { name: "Select a model" }));
    expect(document.querySelector("[data-slot=combobox-content]")?.getAttribute("data-placement")).toBe(
      "top",
    );
  });
});