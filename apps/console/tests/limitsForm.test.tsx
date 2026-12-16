import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RateLimitForm } from "../src/components/RateLimitForm";

describe("rate limit form", () => {
  it("labels max concurrent as per gateway process", () => {
    render(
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
});
