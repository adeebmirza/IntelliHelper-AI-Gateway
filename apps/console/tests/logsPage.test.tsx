import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LogsPage } from "../src/pages/LogsPage";
import { renderWithSession } from "./query";
import type { Me, Org } from "../src/types";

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

function json(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/v1/me") {
        return json(me);
      }
      if (url === "/api/v1/orgs") {
        return json([org]);
      }
      if (url === "/api/v1/orgs/org-1/teams") {
        return json([{ id: "team-1", name: "Platform", slug: "platform" }]);
      }
      if (url === "/api/v1/teams/team-1/projects") {
        return json([]);
      }
      if (url.startsWith("/api/v1/orgs/org-1/requests")) {
        return json({ requests: [], next_before: null });
      }
      if (url === "/api/v1/orgs/org-1/deployments" || url === "/api/v1/orgs/org-1/routes") {
        return json([]);
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("logs page", () => {
  it("shows the empty state and hides load older when there is no next page", async () => {
    renderWithSession(<LogsPage />);

    expect(await screen.findByText("Logging is on, nothing recorded.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();
    expect(calls).toContain("/api/v1/orgs/org-1/requests?limit=100");
  });
});
