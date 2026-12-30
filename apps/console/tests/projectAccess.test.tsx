import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { ProjectDetailPage } from "../src/pages/ProjectDetailPage";
import { ProjectsPage } from "../src/pages/ProjectsPage";
import { TeamDetailPage } from "../src/pages/TeamDetailPage";
import type { Me, Org, Project, Route as ModelRoute, Team } from "../src/types";
import { renderWithSession } from "./query";

const org: Org = {
  id: "org-1",
  name: "Acme",
  slug: "acme",
  request_body_retention: "off",
  sso_required: false,
};

const platform: Team = { id: "team-platform", name: "Platform", slug: "platform" };
const nebius: Team = { id: "team-nebius", name: "Nebius", slug: "nebius" };

function project(partial: Pick<Project, "id" | "team_id" | "name" | "slug" | "environment">): Project {
  return { org_id: "org-1", ip_allowlist: [], ...partial };
}

const intellihelper = project({
  id: "proj-dev",
  team_id: platform.id,
  name: "Intellihelper",
  slug: "intellihelper",
  environment: "development",
});
const nebiusApp = project({
  id: "proj-prod",
  team_id: nebius.id,
  name: "Nebius app",
  slug: "nebius",
  environment: "production",
});

const owner: Me = {
  id: "user-1",
  email: "owner@example.com",
  name: "Owner",
  must_change_password: false,
  org_memberships: [{ org_id: "org-1", role: "owner" }],
  team_memberships: [],
};

function member(role: "team_admin" | "developer" | "viewer", teamId: string): Me {
  return {
    id: "user-2",
    email: "member@example.com",
    name: "Member",
    must_change_password: false,
    org_memberships: [{ org_id: "org-1", role: "member" }],
    team_memberships: [{ team_id: teamId, role }],
  };
}

let actor: Me = owner;
let modelRoutes: ModelRoute[] = [];
const calls: { method: string; url: string; body: unknown }[] = [];

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function visibleTeams(): Team[] {
  if (actor.org_memberships[0]?.role === "owner") {
    return [platform, nebius];
  }
  const ids = new Set(actor.team_memberships.map((entry) => entry.team_id));
  return [platform, nebius].filter((team) => ids.has(team.id));
}

beforeEach(() => {
  actor = owner;
  modelRoutes = [
    {
      project_id: intellihelper.id,
      public_model: "gemini",
      capability: "text.chat",
      strategy: "priority",
      max_attempts: 2,
      per_try_timeout_ms: 30_000,
      total_timeout_ms: 60_000,
      targets: [{ position: 0, deployment_id: "dep-gemini", weight: 1 }],
    },
  ];
  calls.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, url, body });
      if (url === "/api/v1/me") return json(actor);
      if (url === "/api/v1/orgs") return json([org]);
      if (url === "/api/v1/orgs/org-1/teams") return json(visibleTeams());
      if (url === "/api/v1/teams/team-platform/projects") return json([intellihelper]);
      if (url === "/api/v1/teams/team-nebius/projects") return json([nebiusApp]);
      if (url === "/api/v1/orgs/org-1/routes") return json(modelRoutes);
      if (url === "/api/v1/orgs/org-1/deployments") {
        return json([
          {
            id: "dep-gemini",
            credential_id: "cred-1",
            provider_model: "gemini-test",
            capability: "text.chat",
            alias: "gemini",
            enabled: true,
          },
          {
            id: "dep-muse",
            credential_id: "cred-1",
            provider_model: "muse-ember",
            capability: "text.chat",
            alias: "muse",
            enabled: true,
          },
        ]);
      }
      if (url === "/api/v1/teams/team-nebius/members" || url === "/api/v1/teams/team-platform/members") {
        return json([{ user_id: "user-2", email: "ada@example.com", role: "developer" }]);
      }
      if (method === "PUT" && url === "/api/v1/projects/proj-dev/routes/muse") {
        modelRoutes = [
          ...modelRoutes,
          {
            project_id: intellihelper.id,
            public_model: "muse",
            capability: "text.chat",
            strategy: "priority",
            max_attempts: 2,
            per_try_timeout_ms: 30_000,
            total_timeout_ms: 60_000,
            targets: [{ position: 0, deployment_id: "dep-muse", weight: 1 }],
          },
        ];
        return json(modelRoutes[1]);
      }
      if (method === "DELETE" && url === "/api/v1/projects/proj-dev/routes/gemini") {
        modelRoutes = modelRoutes.filter((route) => route.public_model !== "gemini");
        return json(null, 204);
      }
      if (method === "PATCH" && url === "/api/v1/projects/proj-dev") {
        return json({ ...intellihelper, ...body });
      }
      if (method === "PATCH" && url === "/api/v1/teams/team-platform") {
        return json({ ...platform, name: body.name });
      }
      if (method === "PATCH" && url === "/api/v1/teams/team-nebius/members/user-2") {
        return json({ user_id: "user-2", email: "ada@example.com", role: body.role });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAt(path: string) {
  return renderWithSession(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
        <Route path="/teams/:teamId" element={<TeamDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("project and team access", () => {
  it("lists every team's projects and can narrow to one team", async () => {
    const user = userEvent.setup();
    renderAt("/projects");

    expect(await screen.findByRole("link", { name: "Intellihelper" })).toHaveAttribute("href", "/projects/proj-dev");
    expect(screen.getByRole("link", { name: "Nebius app" })).toHaveAttribute("href", "/projects/proj-prod");
    expect(screen.getByRole("link", { name: "Platform" })).toHaveAttribute("href", "/teams/team-platform");
    expect(screen.getByRole("link", { name: "Nebius" })).toHaveAttribute("href", "/teams/team-nebius");

    await user.click(screen.getByRole("button", { name: "Team" }));
    await user.click(screen.getByRole("option", { name: "Platform" }));

    expect(screen.getByRole("link", { name: "Intellihelper" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Nebius app" })).not.toBeInTheDocument();
  });

  it("publishes a model on the open project and removes one already there", async () => {
    const user = userEvent.setup();
    renderAt("/projects/proj-dev");

    expect(await screen.findByRole("heading", { name: "Intellihelper" })).toBeInTheDocument();
    expect(await screen.findByRole("cell", { name: "gemini" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add model" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Model" }));
    await user.click(screen.getByRole("option", { name: /muse/ }));
    await user.click(dialog.getByRole("button", { name: "Add to this project" }));

    expect(await screen.findByRole("cell", { name: "muse" })).toBeInTheDocument();
    const publish = calls.find((call) => call.method === "PUT");
    expect(publish).toMatchObject({
      url: "/api/v1/projects/proj-dev/routes/muse",
      body: {
        capability: "text.chat",
        strategy: "priority",
        targets: [{ position: 0, deployment_id: "dep-muse", weight: 1 }],
      },
    });

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Intellihelper app");
    await user.click(screen.getByRole("button", { name: "Save project" }));
    expect(calls.some((call) => call.method === "PATCH" && call.body && (call.body as { name: string }).name === "Intellihelper app")).toBe(true);

    await user.click(within(screen.getByRole("row", { name: /gemini/ })).getByRole("button", { name: "Remove" }));
    expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/routes/gemini"))).toBe(true);
  });

  it("lets a developer add a model on their own development project", async () => {
    actor = member("developer", platform.id);
    renderAt("/projects/proj-dev");
    expect(await screen.findByRole("button", { name: "Add model" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create a model" })).not.toBeInTheDocument();
  });

  it("lets a developer publish on their development project only", async () => {
    actor = member("developer", nebius.id);
    renderAt("/projects/proj-prod");
    expect(await screen.findByRole("heading", { name: "Nebius app" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add model" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("lets a team admin publish on a production project in their team", async () => {
    actor = member("team_admin", nebius.id);
    renderAt("/projects/proj-prod");
    expect(await screen.findByRole("button", { name: "Add model" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create a model" })).not.toBeInTheDocument();
  });

  it("hides model changes from a viewer and still shows the published name", async () => {
    actor = member("viewer", platform.id);
    modelRoutes = [
      {
        project_id: intellihelper.id,
        public_model: "gemini",
        capability: "text.chat",
        strategy: "priority",
        max_attempts: 2,
        per_try_timeout_ms: 30_000,
        total_timeout_ms: 60_000,
        targets: [{ position: 0, deployment_id: "dep-gemini", weight: 1 }],
      },
    ];
    renderAt("/projects/proj-dev");
    expect(await screen.findByRole("cell", { name: "gemini" })).toBeInTheDocument();
    expect(screen.getByText("You can look at the models on this project. You cannot change them.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add model" })).not.toBeInTheDocument();
    expect(screen.getByText("Any address")).toBeInTheDocument();
  });

  it("hides a project that belongs to another team", async () => {
    actor = member("developer", nebius.id);
    renderAt("/projects/proj-dev");
    const note = await screen.findByText(/organization/);
    expect(note.textContent).toContain("not in this organization");
  });

  it("opens a team so its project can be changed, and keeps delete off while projects remain", async () => {
    const user = userEvent.setup();
    renderAt("/teams/team-platform");

    expect(await screen.findByRole("link", { name: "Intellihelper" })).toHaveAttribute("href", "/projects/proj-dev");
    expect(screen.getByRole("button", { name: "Delete team" })).toBeDisabled();

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Platform apps");
    await user.click(screen.getByRole("button", { name: "Save name" }));
    expect(calls.some((call) => call.method === "PATCH" && call.url === "/api/v1/teams/team-platform")).toBe(true);

    await user.selectOptions(screen.getByLabelText("Role ada@example.com"), "viewer");
    expect(
      calls.some(
        (call) =>
          call.method === "PATCH" &&
          call.url === "/api/v1/teams/team-platform/members/user-2" &&
          (call.body as { role?: string }).role === "viewer",
      ),
    ).toBe(true);
  });
});
