import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { ModelFormPage } from "../src/pages/ModelFormPage";
import { useSession } from "../src/session";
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
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/me") return json(me);
      if (url === "/api/v1/orgs") return json([org]);
      if (url === "/api/v1/orgs/org-1/teams") {
        return json([{ id: "team-1", name: "Platform", slug: "platform" }]);
      }
      if (url === "/api/v1/teams/team-1/projects") {
        return json([
          {
            id: "proj-alpha",
            org_id: "org-1",
            team_id: "team-1",
            name: "Alpha",
            slug: "alpha",
            environment: "development",
            ip_allowlist: [],
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/credentials") {
        return json([
          {
            id: "cred-1",
            name: "Nebius",
            provider: "openai",
            base_url: "https://example.test",
            anthropic_version_default: null,
            search_engine: null,
            created_at: "2026-01-01T00:00:00Z",
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/deployments") {
        return json([
          {
            id: "dep-1",
            credential_id: "cred-1",
            provider_model: "already-there",
            capability: "text.chat",
            alias: "already-there",
            enabled: true,
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/routes") return json([]);
      if (url === "/api/v1/orgs/org-1/prices") return json([]);
      if (url === "/api/v1/orgs/org-1/credentials/cred-1/models") {
        return json({
          mode: "list",
          price_source: "none",
          note: "",
          models: [
            {
              id: "gemini-test",
              label: "Gemini test",
              capability: "text.chat",
              input_micro_usd_per_mtok: null,
              output_micro_usd_per_mtok: null,
              cache_read_micro_usd_per_mtok: null,
              cache_write_micro_usd_per_mtok: null,
            },
          ],
        });
      }
      if (url === "/api/v1/orgs/org-1/credentials/cred-1/check" && init?.method === "POST") {
        return json({
          ok: true,
          http_status: 200,
          message: "pong",
          prompt: "ping",
          reply: "pong",
          image: null,
          error: null,
        });
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ReadyForm() {
  const { status } = useSession();
  if (status !== "ready") {
    return null;
  }
  return <ModelFormPage />;
}

function renderForm(path: string) {
  renderWithSession(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/models/new" element={<ReadyForm />} />
        <Route path="/models/:deploymentId/edit" element={<ReadyForm />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("model form", () => {
  it("adds a model without a project picker and checks the selected model", async () => {
    const user = userEvent.setup();
    renderForm("/models/new");

    expect(await screen.findByRole("heading", { name: "Add a model" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Projects")).toBeNull();

    await user.click(await screen.findByRole("button", { name: "Provider" }));
    await user.click(await screen.findByRole("option", { name: "Nebius" }));

    const check = await screen.findByRole("button", { name: "Check model" });
    expect(check).toBeDisabled();

    await user.click(await screen.findByText("Select models"));
    await user.click(await screen.findByRole("option", { name: /Gemini test/ }));

    expect(screen.getByRole("button", { name: "Check model" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Check model" }));
    expect(await screen.findByRole("heading", { name: "Model answered" })).toBeInTheDocument();
    expect(screen.getByText("pong")).toBeInTheDocument();
  });

  it("keeps project publishing on the edit page", async () => {
    renderForm("/models/dep-1/edit");

    expect(await screen.findByRole("heading", { name: "Edit model" })).toBeInTheDocument();
    expect(await screen.findByText("Projects")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check model" })).toBeEnabled();
  });
});
