import type { Deployment, PriceRow, Route, TokenPrice, UsageRow } from "../types";

export interface UsageTotals {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Null when every row in the group has no stored price. */
  cost_micro_usd: number | null;
  unpriced_requests: number;
  /** Requests whose provider counts cache tokens inside input, OpenAI-style. */
  cache_in_input_requests: number;
  /** Requests whose provider counts cache tokens beside input, Anthropic-style. */
  cache_beside_requests: number;
}

export interface ModelStat extends UsageTotals {
  public_model: string;
  capability: string;
  cache_read_share: number | null;
  cache_write_share: number | null;
  price: TokenPrice | null;
  price_varies: boolean;
}

export interface TeamStat extends UsageTotals {
  team_id: string;
  cache_read_share: number | null;
  cache_write_share: number | null;
  share_of_cost: number | null;
  top_model: string | null;
}

export interface CatalogRef {
  public_model: string;
  capability: string;
  provider_model: string | null;
  credential_id: string | null;
}

const EMPTY: UsageTotals = {
  requests: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_micro_usd: null,
  unpriced_requests: 0,
  cache_in_input_requests: 0,
  cache_beside_requests: 0,
};

export type CacheAccounting = "included" | "beside" | "mixed" | "unknown";

function unpricedCount(row: UsageRow): number {
  if (row.unpriced_requests != null) {
    return row.unpriced_requests;
  }
  return row.cost_micro_usd == null ? row.requests : 0;
}

function addCost(current: number | null, next: number | null): number | null {
  if (next == null) {
    return current;
  }
  return (current ?? 0) + next;
}

export function sumUsage(rows: UsageRow[]): UsageTotals {
  const totals = { ...EMPTY };
  for (const row of rows) {
    totals.requests += row.requests;
    totals.input_tokens += row.input_tokens;
    totals.output_tokens += row.output_tokens;
    totals.cache_read_tokens += row.cache_read_tokens;
    totals.cache_write_tokens += row.cache_write_tokens;
    totals.cost_micro_usd = addCost(totals.cost_micro_usd, row.cost_micro_usd);
    totals.unpriced_requests += unpricedCount(row);
    totals.cache_in_input_requests += row.cache_in_input_requests ?? 0;
    totals.cache_beside_requests += row.cache_beside_requests ?? 0;
  }
  return totals;
}

export function cacheAccounting(
  cacheInInputRequests: number,
  cacheBesideRequests: number,
  requests: number,
): CacheAccounting {
  if (requests > 0 && cacheInInputRequests === requests) {
    return "included";
  }
  if (requests > 0 && cacheBesideRequests === requests) {
    return "beside";
  }
  if (cacheInInputRequests > 0 && cacheBesideRequests > 0) {
    return "mixed";
  }
  return "unknown";
}

/**
 * Share of prompt-side tokens served from cache.
 * `included` is the OpenAI shape: cache reads sit inside input tokens.
 * `beside` is the Anthropic shape: cache reads sit next to input tokens.
 * Rows recorded before that split was stored use the count shape.
 */
export function cacheShare(
  inputTokens: number,
  cacheTokens: number,
  accounting: CacheAccounting = "unknown",
): number | null {
  if (inputTokens <= 0 && cacheTokens <= 0) {
    return null;
  }
  if (accounting === "mixed") {
    return null;
  }
  if (accounting === "beside" || (accounting === "unknown" && cacheTokens > inputTokens)) {
    const denominator = inputTokens + cacheTokens;
    return denominator > 0 ? cacheTokens / denominator : null;
  }
  if (inputTokens <= 0) {
    return null;
  }
  return Math.min(cacheTokens, inputTokens) / inputTokens;
}

/** Token bar segments. OpenAI cache reads are drawn once, not added on top of input. */
export function chartTokens(
  inputTokens: number,
  outputTokens: number,
  cacheTokens: number,
  accounting: CacheAccounting,
): { input: number; output: number; cache: number; total: number } {
  const beside = accounting === "beside" || (accounting === "unknown" && cacheTokens > inputTokens);
  if (beside) {
    return {
      input: inputTokens,
      output: outputTokens,
      cache: cacheTokens,
      total: inputTokens + outputTokens + cacheTokens,
    };
  }
  const cache = Math.min(cacheTokens, inputTokens);
  const input = inputTokens - cache;
  return { input, output: outputTokens, cache, total: input + outputTokens + cache };
}

export function formatShare(share: number | null): string {
  if (share == null || !Number.isFinite(share)) {
    return "";
  }
  const rounded = Math.round(share * 1000) / 10;
  const text = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
  return `${text}%`;
}

export function catalogRefs(routes: Route[], deployments: Deployment[]): CatalogRef[] {
  const byId = new Map(deployments.map((deployment) => [deployment.id, deployment]));
  const refs: CatalogRef[] = [];
  for (const route of routes) {
    const targets = route.targets.length > 0 ? route.targets : [undefined];
    for (const target of targets) {
      const deployment = byId.get(target?.deployment_id ?? "");
      refs.push({
        public_model: route.public_model,
        capability: route.capability,
        provider_model: deployment?.provider_model ?? null,
        credential_id: deployment?.credential_id ?? null,
      });
    }
  }
  for (const deployment of deployments) {
    refs.push({
      public_model: deployment.alias || deployment.provider_model,
      capability: deployment.capability,
      provider_model: deployment.provider_model,
      credential_id: deployment.credential_id,
    });
  }
  return refs;
}

function priceKey(provider: string, model: string, capability: string): string {
  return `${provider}\0${model}\0${capability}`;
}

function latestPriceIndex(rows: PriceRow[]): Map<string, PriceRow> {
  const ranked = [...rows].sort((left, right) => right.effective_from.localeCompare(left.effective_from));
  const index = new Map<string, PriceRow>();
  for (const row of ranked) {
    const key = priceKey(row.provider, row.provider_model, row.capability);
    if (!index.has(key)) {
      index.set(key, row);
    }
  }
  return index;
}

function samePrice(left: TokenPrice, right: TokenPrice): boolean {
  return (
    left.input_micro_usd_per_mtok === right.input_micro_usd_per_mtok &&
    left.output_micro_usd_per_mtok === right.output_micro_usd_per_mtok &&
    left.cache_read_micro_usd_per_mtok === right.cache_read_micro_usd_per_mtok &&
    left.cache_write_micro_usd_per_mtok === right.cache_write_micro_usd_per_mtok
  );
}

function resolvePrice(
  providerModel: string | null,
  capability: string,
  credentialId: string | null,
  providerByCredential: Map<string, string>,
  index: Map<string, PriceRow>,
): { price: TokenPrice | null; price_varies: boolean } {
  if (!providerModel) {
    return { price: null, price_varies: false };
  }
  const provider = credentialId ? providerByCredential.get(credentialId) : undefined;
  if (provider) {
    const match = index.get(priceKey(provider, providerModel, capability));
    return { price: match ?? null, price_varies: false };
  }
  const matches = [...index.values()].filter(
    (row) => row.provider_model === providerModel && row.capability === capability,
  );
  const unique = new Map<string, PriceRow>();
  for (const row of matches) {
    unique.set(priceKey(row.provider, row.provider_model, row.capability), row);
  }
  const found = [...unique.values()];
  if (found.length === 0) {
    return { price: null, price_varies: false };
  }
  const first = found[0];
  if (!first) {
    return { price: null, price_varies: false };
  }
  const varies = found.some((row) => !samePrice(row, first));
  return { price: varies ? null : first, price_varies: varies };
}

function withShares<T extends UsageTotals>(totals: T): T & {
  cache_read_share: number | null;
  cache_write_share: number | null;
} {
  return {
    ...totals,
    cache_read_share: cacheShare(
      totals.input_tokens,
      totals.cache_read_tokens,
      cacheAccounting(totals.cache_in_input_requests, totals.cache_beside_requests, totals.requests),
    ),
    cache_write_share: cacheShare(
      totals.input_tokens,
      totals.cache_write_tokens,
      cacheAccounting(totals.cache_in_input_requests, totals.cache_beside_requests, totals.requests),
    ),
  };
}

export function logoHint(publicModel: string, catalog: CatalogRef[]): string | undefined {
  const match = catalog.find(
    (ref) => ref.public_model === publicModel && ref.provider_model && ref.provider_model !== publicModel,
  );
  return match?.provider_model ?? undefined;
}

export function modelStats(
  rows: UsageRow[],
  catalog: CatalogRef[],
  prices: PriceRow[],
  providerByCredential: Map<string, string>,
): ModelStat[] {
  const index = latestPriceIndex(prices);
  const grouped = new Map<string, UsageTotals & { refs: CatalogRef[] }>();

  function ensure(model: string, capability: string) {
    const key = `${model}\0${capability}`;
    const existing = grouped.get(key);
    if (existing) {
      return existing;
    }
    const created = { ...EMPTY, refs: [] as CatalogRef[] };
    grouped.set(key, created);
    return created;
  }

  for (const row of rows) {
    const bucket = ensure(row.public_model, row.capability);
    bucket.requests += row.requests;
    bucket.input_tokens += row.input_tokens;
    bucket.output_tokens += row.output_tokens;
    bucket.cache_read_tokens += row.cache_read_tokens;
    bucket.cache_write_tokens += row.cache_write_tokens;
    bucket.cost_micro_usd = addCost(bucket.cost_micro_usd, row.cost_micro_usd);
    bucket.unpriced_requests += unpricedCount(row);
    bucket.cache_in_input_requests += row.cache_in_input_requests ?? 0;
    bucket.cache_beside_requests += row.cache_beside_requests ?? 0;
  }
  for (const ref of catalog) {
    ensure(ref.public_model, ref.capability).refs.push(ref);
  }

  const stats: ModelStat[] = [];
  for (const [key, bucket] of grouped) {
    const separator = key.indexOf("\0");
    const publicModel = key.slice(0, separator);
    const capability = key.slice(separator + 1);
    if (!publicModel) {
      continue;
    }
    const priced = bucket.refs
      .map((ref) =>
        resolvePrice(
          ref.provider_model,
          capability,
          ref.credential_id,
          providerByCredential,
          index,
        ),
      )
      .filter((item) => item.price || item.price_varies);
    const first = priced[0];
    const varies =
      priced.some((item) => item.price_varies) ||
      priced.some((item) => first?.price && item.price && !samePrice(item.price, first.price));
    const totals = withShares({
      requests: bucket.requests,
      input_tokens: bucket.input_tokens,
      output_tokens: bucket.output_tokens,
      cache_read_tokens: bucket.cache_read_tokens,
      cache_write_tokens: bucket.cache_write_tokens,
      cost_micro_usd: bucket.cost_micro_usd,
      unpriced_requests: bucket.unpriced_requests,
      cache_in_input_requests: bucket.cache_in_input_requests,
      cache_beside_requests: bucket.cache_beside_requests,
    });
    stats.push({
      public_model: publicModel,
      capability,
      ...totals,
      price: varies ? null : (first?.price ?? null),
      price_varies: varies,
    });
  }
  stats.sort((left, right) => {
    const costOrder = (right.cost_micro_usd ?? -1) - (left.cost_micro_usd ?? -1);
    if (costOrder !== 0) {
      return costOrder;
    }
    if (right.requests !== left.requests) {
      return right.requests - left.requests;
    }
    return left.public_model.localeCompare(right.public_model);
  });
  return stats;
}

export function currentPrices(rows: PriceRow[]): PriceRow[] {
  return [...latestPriceIndex(rows).values()];
}

export function topModel(stats: ModelStat[]): ModelStat | null {
  return stats.find((stat) => (stat.cost_micro_usd ?? 0) > 0) ?? null;
}

export function teamStats(rows: UsageRow[]): TeamStat[] {
  const orgCost = sumUsage(rows).cost_micro_usd;
  const byTeam = new Map<string, UsageTotals>();
  const modelCost = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const totals = byTeam.get(row.team_id) ?? { ...EMPTY };
    totals.requests += row.requests;
    totals.input_tokens += row.input_tokens;
    totals.output_tokens += row.output_tokens;
    totals.cache_read_tokens += row.cache_read_tokens;
    totals.cache_write_tokens += row.cache_write_tokens;
    totals.cost_micro_usd = addCost(totals.cost_micro_usd, row.cost_micro_usd);
    totals.unpriced_requests += unpricedCount(row);
    totals.cache_in_input_requests += row.cache_in_input_requests ?? 0;
    totals.cache_beside_requests += row.cache_beside_requests ?? 0;
    byTeam.set(row.team_id, totals);
    if (row.cost_micro_usd != null && row.cost_micro_usd > 0) {
      const models = modelCost.get(row.team_id) ?? new Map<string, number>();
      models.set(row.public_model, (models.get(row.public_model) ?? 0) + row.cost_micro_usd);
      modelCost.set(row.team_id, models);
    }
  }
  const stats: TeamStat[] = [];
  for (const [teamId, totals] of byTeam) {
    let top: string | null = null;
    let topCost = 0;
    for (const [model, cost] of modelCost.get(teamId) ?? []) {
      if (cost > topCost) {
        top = model;
        topCost = cost;
      }
    }
    stats.push({
      team_id: teamId,
      ...withShares(totals),
      share_of_cost:
        orgCost != null && orgCost > 0 && totals.cost_micro_usd != null
          ? totals.cost_micro_usd / orgCost
          : null,
      top_model: top,
    });
  }
  stats.sort((left, right) => (right.cost_micro_usd ?? -1) - (left.cost_micro_usd ?? -1));
  return stats;
}

export interface DetailGroup extends UsageTotals {
  project_id: string;
  key_id: string;
  public_model: string;
}

export function detailGroups(rows: UsageRow[]): DetailGroup[] {
  const groups = new Map<string, DetailGroup>();
  for (const row of rows) {
    const key = `${row.project_id}|${row.key_id}|${row.public_model}`;
    const existing = groups.get(key);
    if (existing) {
      existing.requests += row.requests;
      existing.input_tokens += row.input_tokens;
      existing.output_tokens += row.output_tokens;
      existing.cache_read_tokens += row.cache_read_tokens;
      existing.cache_write_tokens += row.cache_write_tokens;
      existing.cost_micro_usd = addCost(existing.cost_micro_usd, row.cost_micro_usd);
      existing.unpriced_requests += unpricedCount(row);
      existing.cache_in_input_requests += row.cache_in_input_requests ?? 0;
      existing.cache_beside_requests += row.cache_beside_requests ?? 0;
    } else {
      groups.set(key, {
        project_id: row.project_id,
        key_id: row.key_id,
        public_model: row.public_model,
        requests: row.requests,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_read_tokens: row.cache_read_tokens,
        cache_write_tokens: row.cache_write_tokens,
        cost_micro_usd: addCost(null, row.cost_micro_usd),
        unpriced_requests: unpricedCount(row),
        cache_in_input_requests: row.cache_in_input_requests ?? 0,
        cache_beside_requests: row.cache_beside_requests ?? 0,
      });
    }
  }
  return [...groups.values()];
}
