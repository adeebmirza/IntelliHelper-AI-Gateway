import { describe, expect, it } from "vitest";

import {
  cacheShare,
  catalogRefs,
  chartTokens,
  detailGroups,
  formatShare,
  modelStats,
  sumUsage,
  teamStats,
  topModel,
} from "../src/lib/analytics";
import type { Deployment, PriceRow, Route, UsageRow } from "../src/types";

function row(overrides: Partial<UsageRow> & Pick<UsageRow, "public_model">): UsageRow {
  return {
    bucket_start: "2026-12-01T00:00:00.000Z",
    team_id: "team-1",
    project_id: "project-1",
    key_id: "key-1",
    capability: "text.chat",
    requests: 1,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micro_usd: 0,
    ...overrides,
  };
}

describe("cache share", () => {
  it("treats cache reads that fit inside input as a subset", () => {
    expect(cacheShare(100, 25)).toBe(0.25);
    expect(formatShare(0.25)).toBe("25%");
  });

  it("adds cache tokens that the provider reported beside input", () => {
    expect(cacheShare(10, 40)).toBeCloseTo(40 / 50);
    expect(cacheShare(100, 25, "beside")).toBeCloseTo(25 / 125);
    expect(cacheShare(100, 25, "included")).toBe(0.25);
    expect(chartTokens(100, 10, 25, "included")).toEqual({ input: 75, output: 10, cache: 25, total: 110 });
    expect(chartTokens(100, 10, 25, "beside").total).toBe(135);
    expect(formatShare(40 / 50)).toBe("80%");
  });

  it("returns nothing when both counts are zero", () => {
    expect(cacheShare(0, 0)).toBeNull();
    expect(formatShare(null)).toBe("");
  });
});

describe("analytics groups", () => {
  const price: PriceRow = {
    provider: "openai",
    provider_model: "gpt-4.1",
    capability: "text.chat",
    effective_from: "2026-01-01T00:00:00.000Z",
    source: "manual",
    input_micro_usd_per_mtok: 2_000_000,
    output_micro_usd_per_mtok: 8_000_000,
    cache_read_micro_usd_per_mtok: 500_000,
    cache_write_micro_usd_per_mtok: null,
  };
  const deployment: Deployment = {
    id: "dep-1",
    credential_id: "cred-1",
    provider_model: "gpt-4.1",
    capability: "text.chat",
    alias: "chat",
    enabled: true,
  };
  const route: Route = {
    project_id: "project-1",
    public_model: "chat",
    capability: "text.chat",
    strategy: "priority",
    max_attempts: 1,
    per_try_timeout_ms: 1000,
    total_timeout_ms: 1000,
    targets: [{ position: 0, deployment_id: "dep-1", weight: 1 }],
  };

  it("joins a call name to its list price and ranks teams by cost", () => {
    const rows = [
      row({
        public_model: "chat",
        requests: 2,
        input_tokens: 100,
        output_tokens: 40,
        cache_read_tokens: 25,
        cost_micro_usd: 1_500_000,
      }),
      row({
        public_model: "chat",
        team_id: "team-2",
        key_id: "key-2",
        requests: 1,
        input_tokens: 10,
        cache_read_tokens: 40,
        cost_micro_usd: 500_000,
      }),
    ];
    const models = modelStats(
      rows,
      catalogRefs([route], [deployment]),
      [price],
      new Map([["cred-1", "openai"]]),
    );
    expect(models[0]).toMatchObject({
      public_model: "chat",
      requests: 3,
      input_tokens: 110,
      cache_read_tokens: 65,
      cost_micro_usd: 2_000_000,
      price_varies: false,
    });
    expect(models[0]?.price?.input_micro_usd_per_mtok).toBe(2_000_000);

    const teams = teamStats(rows);
    expect(teams.map((team) => team.team_id)).toEqual(["team-1", "team-2"]);
    expect(teams[0]?.share_of_cost).toBe(0.75);
    expect(teams[0]?.top_model).toBe("chat");
  });

  it("groups one team by key", () => {
    const rows = [
      row({ public_model: "chat", key_id: "key-1", requests: 2, cost_micro_usd: 10 }),
      row({ public_model: "chat", key_id: "key-2", requests: 1, cost_micro_usd: 4 }),
    ];
    const groups = detailGroups(rows);
    expect(groups.map((group) => group.key_id).sort()).toEqual(["key-1", "key-2"]);
    expect(groups.every((group) => group.project_id === "project-1" && group.public_model === "chat")).toBe(
      true,
    );
  });

  it("leaves a missing price blank instead of treating it as zero", () => {
    const totals = teamStats([
      row({ public_model: "gemini-3.5-flash", cost_micro_usd: null, requests: 2 }),
    ]);
    expect(totals[0]?.cost_micro_usd).toBeNull();
    expect(totals[0]?.unpriced_requests).toBe(2);
    expect(totals[0]?.share_of_cost).toBeNull();
    expect(totals[0]?.top_model).toBeNull();
    expect(topModel([])).toBeNull();
  });

  it("keeps a known cost and the unpriced request count in the same row", () => {
    const totals = sumUsage([
      row({ public_model: "chat", requests: 3, cost_micro_usd: 100, unpriced_requests: 1 }),
    ]);
    expect(totals.cost_micro_usd).toBe(100);
    expect(totals.unpriced_requests).toBe(1);
  });

  it("keeps a deployment that has no route", () => {
    const models = modelStats([], catalogRefs([], [deployment]), [price], new Map([["cred-1", "openai"]]));
    expect(models).toHaveLength(1);
    expect(models[0]?.requests).toBe(0);
    expect(models[0]?.price?.output_micro_usd_per_mtok).toBe(8_000_000);
  });

  it("marks a call name as varying when a backup target has another price", () => {
    const backup: Deployment = {
      ...deployment,
      id: "dep-2",
      credential_id: "cred-2",
      provider_model: "gpt-4.1-mini",
      alias: null,
    };
    const fallback: Route = {
      ...route,
      targets: [
        { position: 0, deployment_id: "dep-1", weight: 1 },
        { position: 1, deployment_id: "dep-2", weight: 1 },
      ],
    };
    const other: PriceRow = { ...price, provider_model: "gpt-4.1-mini", input_micro_usd_per_mtok: 400_000 };
    const models = modelStats(
      [],
      catalogRefs([fallback], [deployment, backup]),
      [price, other],
      new Map([
        ["cred-1", "openai"],
        ["cred-2", "openai"],
      ]),
    );
    expect(models.find((model) => model.public_model === "chat")?.price_varies).toBe(true);
  });
});
