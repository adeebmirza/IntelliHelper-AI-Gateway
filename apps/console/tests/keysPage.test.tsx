import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeysPage } from "../src/pages/KeysPage";
import type { KeyMeta, Me, Org, Project } from "../src/types";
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

function project(id: string, name: string): Project {
  return {
    id,
    org_id: "org-1",
    team_id: "team-1",
    name,
    slug: name.toLowerCase(),
    environment: "development",
    ip_allowlist: [],
  };
}

function key(id: string, name: string): KeyMeta {
  return {
    id,
    name,
    prefix: "ih_live",
    project_ids: ["proj-alpha"],
    expires_at: null,
    model_allowlist: null,
    created_at: "2026-01-01T00:00:00Z",
    revoked_at: null,
  };
}

const alpha = project("proj-alpha", "Alpha");
const beta = project("proj-beta", "Beta");

function json(body: unknown): Response {
  return {
    ok: true,
    status: 200,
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
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === "/api/v1/me") return json(me);
      if (url === "/api/v1/orgs") return json([org]);
      if (url === "/api/v1/orgs/org-1/teams") {
        return json([{ id: "team-1", name: "Platform", slug: "platform" }]);
      }
      if (url === "/api/v1/teams/team-1/projects") return json([alpha, beta]);
      if (url === "/api/v1/projects/proj-alpha/keys") return json([key("key-1", "Mobile app")]);
      if (url === "/api/v1/projects/proj-beta/keys") return json([]);
      if (url === "/api/v1/orgs/org-1/deployments") {
        return json([]);
      }
      if (url === "/api/v1/orgs/org-1/routes") {
        return json([
          {
            project_id: "proj-alpha",
            public_model: "Adeeb model",
            capability: "text.chat",
            strategy: "priority",
            max_attempts: 1,
            per_try_timeout_ms: 1000,
            total_timeout_ms: 1000,
            targets: [],
          },
        ]);
      }
      if (url.startsWith("/api/v1/orgs/org-1/usage")) return json({ rows: [] });
      if (url.startsWith("/api/v1/budgets")) return json([]);
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("keys page", () => {
  it("lists every key and names projects that have none", async () => {
    renderWithSession(<KeysPage />);

    expect(await screen.findByLabelText("Project")).toHaveTextContent("All API keys");
    expect(await screen.findByText("Mobile app")).toBeInTheDocument();
    expect(screen.getByText("No API key: Platform / Beta.")).toBeInTheDocument();
  });

  it("says whether the selected project has an API key", async () => {
    const user = userEvent.setup();
    renderWithSession(<KeysPage />);

    const projectSelect = await screen.findByLabelText("Project");
    await user.click(projectSelect);
    await user.click(await screen.findByRole("option", { name: "Platform / Alpha" }));
    expect(await screen.findByText("This project has an API key.")).toBeInTheDocument();
    expect(screen.getByText("Mobile app")).toBeInTheDocument();

    await user.click(screen.getByLabelText("Project"));
    await user.click(await screen.findByRole("option", { name: "Platform / Beta" }));
    expect(await screen.findByText("This project has no API key.")).toBeInTheDocument();
    expect(screen.queryByText("Mobile app")).toBeNull();
  });

  it("picks published models and a spend limit instead of a typed allowlist", async () => {
    const user = userEvent.setup();
    renderWithSession(<KeysPage />);

    await user.click(await screen.findByRole("button", { name: "Issue key" }));
    expect(await screen.findByRole("checkbox", { name: "Adeeb model" })).toBeInTheDocument();
    expect(screen.getByLabelText("Monthly spend limit")).toBeInTheDocument();
    expect(screen.getByLabelText("Daily spend limit")).toBeInTheDocument();
    expect(screen.queryByLabelText("Model allowlist")).toBeNull();
    await user.type(screen.getByLabelText("Models"), "adeeb");
    expect(screen.getByRole("checkbox", { name: "Adeeb model" })).toBeInTheDocument();
  });
});
