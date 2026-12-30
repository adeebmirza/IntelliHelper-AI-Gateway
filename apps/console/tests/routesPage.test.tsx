import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import { RoutesPage } from "../src/pages/RoutesPage";
import { renderWithSession } from "./query";
import type { Me, Org, Project, Route } from "../src/types";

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

const project: Project = {
  id: "project-1",
  org_id: "org-1",
  team_id: "team-1",
  name: "App",
  slug: "app",
  environment: "development",
  ip_allowlist: [],
};

function route(publicModel: string, capability: string): Route {
  return {
    project_id: project.id,
    public_model: publicModel,
    capability,
    strategy: "priority",
    max_attempts: 1,
    per_try_timeout_ms: 1000,
    total_timeout_ms: 1000,
    targets: [],
  };
}

function json(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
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
        return json([project]);
      }
      if (url === "/api/v1/orgs/org-1/routes") {
        return json([route("chat", "text.chat"), route("scan", "vision.ocr")]);
      }
      if (url === "/api/v1/orgs/org-1/deployments") {
        return json([]);
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routes page", () => {
  it("marks a reserved capability as not available", async () => {
    renderWithSession(
      <MemoryRouter>
        <RoutesPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Routes" })).toBeInTheDocument();
    const row = await screen.findByRole("row", { name: /vision\.ocr/ });
    expect(within(row).getByText("not available")).toBeInTheDocument();
    expect(screen.getAllByText("not available")).toHaveLength(1);
  });

  it("says a reserved capability is not available in the editor", async () => {
    const user = userEvent.setup();
    renderWithSession(
      <MemoryRouter>
        <RoutesPage />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: "Add route" }));
    const select = await screen.findByLabelText("Capability");
    await user.selectOptions(select, "image.generate");

    expect(
      screen.getByText(
        "Not available. The gateway answers this path with 501 until an adapter ships.",
      ),
    ).toBeInTheDocument();
  });
});
