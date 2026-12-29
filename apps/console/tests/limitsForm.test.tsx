import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RateLimitForm } from "../src/components/RateLimitForm";
import { renderWithQuery } from "./query";

describe("rate limit form", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("labels max concurrent as per gateway process", () => {
    renderWithQuery(
      <RateLimitForm
        scopeType="org"
        scopeId="org-1"
        initial={null}
        canWrite
        onChanged={() => {}}
      />,
    );

    const concurrent = screen.getByLabelText(/per gateway process/i);
    expect(concurrent).toHaveAttribute("id", "limit-concurrent");
    expect(screen.getByLabelText("Requests per minute")).toBeInTheDocument();
    expect(screen.getByLabelText("Tokens per minute")).toBeInTheDocument();
  });

  it("rejects a fractional limit instead of clearing the cap", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderWithQuery(
      <RateLimitForm
        scopeType="org"
        scopeId="org-1"
        initial={null}
        canWrite
        onChanged={() => {}}
      />,
    );

    const rpm = screen.getByLabelText("Requests per minute");
    fireEvent.change(rpm, { target: { value: "1.5" } });
    fireEvent.submit(rpm.closest("form") as HTMLFormElement);

    expect(screen.getByText("Enter a whole number greater than zero, or leave the field empty.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
