import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UsagePage } from "../src/pages/UsagePage";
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
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === "/api/v1/me") return json(me);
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
      if (url.startsWith("/api/v1/orgs/org-1/usage")) {
        return json({
          rows: [
            {
              bucket_start: "2026-12-01T00:00:00.000Z",
              team_id: "team-1",
              project_id: "project-1",
              key_id: "key-1234567890",
              public_model: "chat",
              capability: "text.chat",
              requests: 4,
              input_tokens: 100,
              output_tokens: 20,
              cache_read_tokens: 25,
              cache_write_tokens: 0,
              cost_micro_usd: 1_500_000,
            },
          ],
        });
      }
      if (url === "/api/v1/orgs/org-1/prices") {
        return json([
          {
            provider: "openai",
            provider_model: "gpt-4.1",
            capability: "text.chat",
            effective_from: "2026-01-01T00:00:00.000Z",
            source: "manual",
            input_micro_usd_per_mtok: 2_000_000,
            output_micro_usd_per_mtok: 8_000_000,
            cache_read_micro_usd_per_mtok: 500_000,
            cache_write_micro_usd_per_mtok: null,
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/deployments") {
        return json([
          {
            id: "dep-1",
            credential_id: "cred-1",
            provider_model: "gpt-4.1",
            capability: "text.chat",
            alias: "chat",
            enabled: true,
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/routes") {
        return json([
          {
            project_id: "project-1",
            public_model: "chat",
            capability: "text.chat",
            strategy: "priority",
            max_attempts: 1,
            per_try_timeout_ms: 1000,
            total_timeout_ms: 1000,
            targets: [{ position: 0, deployment_id: "dep-1", weight: 1 }],
          },
        ]);
      }
      if (url === "/api/v1/orgs/org-1/credentials") {
        return json([
          {
            id: "cred-1",
            name: "OpenAI",
            provider: "openai",
            base_url: "https://api.openai.com/v1",
            anthropic_version_default: null,
            search_engine: null,
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ]);
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("analytics page", () => {
  it("shows spend, cache share, the top model, and team charges", async () => {
    const user = userEvent.setup();
    renderWithSession(<UsagePage />);

    expect(await screen.findByRole("heading", { name: "Analytics" })).toBeInTheDocument();
    expect((await screen.findAllByText("$1.50")).length).toBeGreaterThan(0);
    expect(screen.getByText("25 · 25%")).toBeInTheDocument();
    expect(screen.getAllByText("chat").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("tab", { name: "Teams" }));
    expect(await screen.findByRole("cell", { name: "Platform" })).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Models" }));
    const modelsTable = await screen.findByRole("table", { name: /Every called model/ });
    expect(within(modelsTable).getByRole("cell", { name: "chat" })).toBeInTheDocument();
    expect(within(modelsTable).getByRole("cell", { name: "4" })).toBeInTheDocument();
  });
});
