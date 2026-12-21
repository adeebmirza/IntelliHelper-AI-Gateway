import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginPage } from "../src/pages/LoginPage";
import { SessionProvider } from "../src/session";

function reply(status: number, body: unknown): Response {
  return {
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let loginReply: () => Response;

beforeEach(() => {
  loginReply = () => reply(401, { detail: "unauthorized" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === "/api/v1/me") {
        return reply(401, { detail: "unauthorized" });
      }
      if (url === "/api/v1/login") {
        return loginReply();
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("login page", () => {
  it("sends the organization slug to the OIDC login endpoint", async () => {
    const user = userEvent.setup();
    render(
      <SessionProvider>
        <LoginPage />
      </SessionProvider>,
    );

    const slug = await screen.findByLabelText("Organization");
    expect(slug).toHaveAttribute("name", "org");
    await user.type(slug, "acme");

    const sso = screen.getByRole("button", { name: "Continue with SSO" });
    expect(sso.closest("form")).toHaveAttribute("action", "/api/v1/auth/oidc/login");
    expect(sso.closest("form")).toHaveAttribute("method", "get");
  });

  it("explains that an SSO organization cannot use a password", async () => {
    const user = userEvent.setup();
    loginReply = () => reply(403, { detail: "sso_required" });
    render(
      <SessionProvider>
        <LoginPage />
      </SessionProvider>,
    );

    await user.type(await screen.findByLabelText("Email"), "owner@example.com");
    await user.type(screen.getByLabelText("Password"), "replacement-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(
      await screen.findByText("This organization signs in with SSO. Continue with your identity provider."),
    ).toBeInTheDocument();
  });
});
