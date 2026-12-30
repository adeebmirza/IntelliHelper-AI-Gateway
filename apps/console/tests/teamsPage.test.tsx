import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import { TeamsPage } from "../src/pages/TeamsPage";
import type { Me, Org } from "../src/types";
import { renderWithSession } from "./query";

const me: Me = {
  id: "user-1",
  email: "owner@example.com",
  name: "Owner",
  must_change_password: false,
  org_memberships: [{ org_id: "org-1", role: "owner" }],
  team_memberships: [],
};

const org: Org = {
  id: "org-1",
  name: "Acme",
  slug: "acme",
  request_body_retention: "off",
  sso_required: false,
};

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/v1/me") return json(me);
      if (url === "/api/v1/orgs") return json([org]);
      if (url === "/api/v1/orgs/org-1/teams") {
        return json([{ id: "team-1", name: "Platform", slug: "platform" }]);
      }
      if (url === "/api/v1/teams/team-1/projects") return json([]);
      if (url === "/api/v1/teams/team-1/members") return json([]);
      if (method === "POST" && url === "/api/v1/orgs/org-1/invitations") {
        expect(JSON.parse(String(init?.body))).toEqual({
          email: "dev@example.com",
          org_role: "member",
          team_id: "team-1",
          team_role: "developer",
        });
        return json(
          {
            id: "inv-1",
            email: "dev@example.com",
            expires_at: "2026-01-08T00:00:00Z",
            token: "invite-token",
          },
          201,
        );
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TeamsPage", () => {
  it("creates an invitation link for a new teammate", async () => {
    const user = userEvent.setup();
    renderWithSession(
      <MemoryRouter>
        <TeamsPage />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: "Add teammate" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Email"), "dev@example.com");
    await user.click(dialog.getByRole("button", { name: "Add teammate" }));

    const link = await screen.findByLabelText("Invitation link");
    expect(link).toHaveValue(`${window.location.origin}/join/inv-1?token=invite-token`);
  });
});
