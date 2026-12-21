import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuditPage } from "../src/pages/AuditPage";
import { SessionProvider } from "../src/session";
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

const events = [
  {
    id: "event-1",
    actor_user_id: "user-1",
    action: "key.create",
    target_type: "virtual_key",
    target_id: "a2V5LTE=",
    metadata: { project_id: "project-1" },
    ip: "203.0.113.7",
    created_at: "2026-12-16T20:00:00+00:00",
  },
];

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
      if (url.startsWith("/api/v1/orgs/org-1/audit")) {
        return json({ events, next_before: null });
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("audit page", () => {
  it("renders events and queries the audit endpoint", async () => {
    const user = userEvent.setup();
    render(
      <SessionProvider>
        <AuditPage />
      </SessionProvider>,
    );

    expect(await screen.findByRole("cell", { name: "key.create" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "virtual_key" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "a2V5LTE=" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "203.0.113.7" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: '{"project_id":"project-1"}' })).toBeInTheDocument();
    expect(calls).toContain("/api/v1/orgs/org-1/audit?limit=100");
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();

    await user.type(screen.getByLabelText("Action"), "key.create");
    await user.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() =>
      expect(calls).toContain("/api/v1/orgs/org-1/audit?limit=100&action=key.create"),
    );
  });
});
