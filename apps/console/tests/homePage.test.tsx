import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import { HomePage } from "../src/pages/HomePage";
import type { Me, Org, UsageRow } from "../src/types";
import { renderWithSession } from "./query";

const org: Org = {
  id: "org-1",
  name: "Acme",
  slug: "acme",
  request_body_retention: "off",
  sso_required: false,
};

const owner: Me = {
  id: "user-1",
  email: "owner@example.com",
  name: "Ada Owner",
  must_change_password: false,
  org_memberships: [{ org_id: "org-1", role: "owner" }],
  team_memberships: [],
};

const developer: Me = {
  id: "user-2",
  email: "dev@example.com",
  name: "Dev User",
  must_change_password: false,
  org_memberships: [{ org_id: "org-1", role: "member" }],
  team_memberships: [{ team_id: "team-1", role: "developer" }],
};

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function usageRow(partial: Pick<UsageRow, "public_model" | "requests" | "input_tokens" | "output_tokens">): UsageRow {
  return {
    bucket_start: "2026-12-01T00:00:00Z",
    team_id: "team-1",
    project_id: "project-1",
    key_id: "key-1",
    capability: "text.chat",
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micro_usd: 1_500_000,
    ...partial,
  };
}

function installFetch(actor: Me, rows: UsageRow[] = []) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/v1/me") return json(actor);
      if (url === "/api/v1/orgs") return json([org]);
      if (url === "/api/v1/orgs/org-1/teams") {
        return json([{ id: "team-1", name: "Platform", slug: "platform" }]);
      }
      if (url === "/api/v1/teams/team-1/projects") {
        return json([
          {
            id: "project-1",
            org_id: "org-1",
            team_id: "team-1",
            name: "App",
            slug: "app",
            environment: "development",
            ip_allowlist: [],
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/credentials") return json([]);
      if (url === "/api/v1/orgs/org-1/routes") {
        return json([
          {
            id: "route-1",
            project_id: "project-1",
            public_model: "assistant",
            capability: "text.chat",
            strategy: "priority",
            request_timeout_ms: 60000,
            targets: [],
          },
        ]);
      }
      if (url.startsWith("/api/v1/orgs/org-1/usage")) return json({ rows });
      throw new Error(`unexpected request ${url}`);
    }),
  );
  return calls;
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("HomePage", () => {
  it("shows setup, the call example, and recorded traffic for an owner", async () => {
    installFetch(owner, [
      usageRow({
        public_model: "assistant",
        requests: 4,
        input_tokens: 100,
        output_tokens: 40,
      }),
    ]);
    renderWithSession(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Get started" })).toBeVisible();
    expect(await screen.findByText("2 of 3 steps done")).toBeVisible();
    expect(
      screen.getByText(
        "Ada, connect a provider, publish a model name, and give your app a key. This page shows what is ready and what your apps have called.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("Ready to call")).not.toBeInTheDocument();
    expect(screen.getByText("Connect a provider")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy example" })).toBeVisible();
    expect(screen.getAllByText("assistant").length).toBeGreaterThan(0);
    expect(screen.getByText(/\$1\.50 recorded/)).toBeVisible();
  });

  it("does not ask a developer for provider accounts", async () => {
    const calls = installFetch(developer);
    renderWithSession(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Get started" })).toBeVisible();
    expect(await screen.findByText("Add a model")).toBeVisible();
    expect(screen.queryByText("Connect a provider")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Models/ })).toBeVisible();
    expect(calls.some((url) => url.includes("/credentials"))).toBe(false);
  });
});
