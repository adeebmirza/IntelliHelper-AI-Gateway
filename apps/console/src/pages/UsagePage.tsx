import { useMemo, useState } from "react";

import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { TokenChart } from "../components/UsageChart";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { TEXT } from "../constants";
import {
  cacheAccounting,
  cacheShare,
  catalogRefs,
  chartTokens,
  currentPrices,
  detailGroups,
  formatShare,
  logoHint,
  modelStats,
  sumUsage,
  teamStats,
  topModel,
  type ModelStat,
} from "../lib/analytics";
import { formatCount, formatUsdFromMicro, shortId } from "../lib/format";
import { capabilityLabel, providerLabel } from "../lib/labels";
import { formatUsdPerMillion } from "../lib/price";
import {
  useCredentialsQuery,
  useDeploymentsQuery,
  usePricesQuery,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam, canReadUsage } from "../rbac";
import { useSession } from "../session";
import type { PriceRow, UsageRow } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { Combobox } from "../ui-kit/components/ui/combobox";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

const RANGES = {
  all: { hours: 24 * 90 },
  day: { hours: 24 },
  week: { hours: 24 * 7 },
} as const;

type RangeKey = keyof typeof RANGES;
type TabKey = keyof typeof TEXT.usage.tabs;

const TABS: TabKey[] = ["overview", "models", "teams", "detail"];

function shareText(share: number | null): string {
  return formatShare(share) || TEXT.common.dash;
}

function cacheCard(tokens: number, share: number | null): string {
  if (tokens === 0 && share == null) {
    return TEXT.common.dash;
  }
  return `${formatCount(tokens)} · ${shareText(share)}`;
}

function priceText(micro: number | null | undefined): string {
  return formatUsdPerMillion(micro ?? null);
}

function costText(micro: number | null): string {
  return micro == null ? TEXT.common.dash : formatUsdFromMicro(micro);
}

function ModelName({ name, hint }: { name: string; hint?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ModelLogo name={name} hint={hint} />
      <span className="truncate">{name}</span>
    </span>
  );
}

export function UsagePage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [teamId, setTeamId] = useState("");
  const [range, setRange] = useState<RangeKey>("all");
  const [tab, setTab] = useState<TabKey>("overview");
  const usageAllowed = Boolean(me && orgId && canReadUsage(me, orgId));
  const canPrice = Boolean(me && orgId && allowsAnyTeam(me, "price.read", orgId));
  const canDeployments = Boolean(me && orgId && allowsAnyTeam(me, "deployment.read", orgId));
  const canRoutes = Boolean(me && orgId && allowsAnyTeam(me, "policy.read", orgId));
  const canCredentials = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));

  const since = useMemo(() => {
    const hours = RANGES[range].hours;
    return new Date(Date.now() - hours * 3_600_000).toISOString();
  }, [range]);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, projectId, usageAllowed, since));
  const prices = queryView(usePricesQuery(orgId, usageAllowed && canPrice));
  const deployments = queryView(useDeploymentsQuery(orgId, usageAllowed && canDeployments));
  const routes = queryView(useRoutesQuery(orgId, usageAllowed && canRoutes));
  const credentials = queryView(useCredentialsQuery(orgId, usageAllowed && canCredentials));

  const teamEntries = teams.data ?? [];
  const projects = teamEntries
    .filter((entry) => !teamId || entry.team.id === teamId)
    .flatMap((entry) => entry.projects);
  const projectNames = new Map(
    teamEntries.flatMap((entry) => entry.projects).map((project) => [project.id, project.name]),
  );
  const teamNames = new Map(teamEntries.map((entry) => [entry.team.id, entry.team.name]));

  const rows = useMemo(() => {
    const loaded = usage.data?.rows ?? [];
    return teamId ? loaded.filter((row) => row.team_id === teamId) : loaded;
  }, [usage.data, teamId]);

  const providerByCredential = useMemo(
    () => new Map((credentials.data ?? []).map((credential) => [credential.id, credential.provider])),
    [credentials.data],
  );
  const catalog = useMemo(
    () => catalogRefs(routes.data ?? [], deployments.data ?? []),
    [routes.data, deployments.data],
  );
  const models = useMemo(
    () => modelStats(rows, catalog, prices.data ?? [], providerByCredential),
    [rows, catalog, prices.data, providerByCredential],
  );
  const teamsView = useMemo(() => teamStats(rows), [rows]);
  const groups = useMemo(() => detailGroups(rows), [rows]);
  const totals = useMemo(() => sumUsage(rows), [rows]);
  const leader = useMemo(() => topModel(models), [models]);
  const ranked = models.filter((model) => (model.cost_micro_usd ?? 0) > 0 || model.requests > 0).slice(0, 8);
  const maxCost = Math.max(...ranked.map((model) => model.cost_micro_usd ?? 0), 0);

  const catalogError = prices.error ?? deployments.error ?? routes.error ?? credentials.error;

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader title={TEXT.usage.header.title} description={TEXT.usage.header.description} />
      {!usageAllowed ? <EmptyState>{TEXT.usage.noPermission}</EmptyState> : null}
      {usageAllowed && teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {usageAllowed ? (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field id="usage-team" label={TEXT.usage.teamLabel}>
              <Combobox
                id="usage-team"
                options={[
                  { value: "", label: TEXT.usage.allTeams },
                  ...teamEntries.map((entry) => ({
                    value: entry.team.id,
                    label: entry.team.name,
                  })),
                ]}
                value={teamId}
                placeholder={TEXT.usage.allTeams}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.common.noMatch}
                onValueChange={(next) => {
                  setTeamId(next);
                  if (projectId && next) {
                    const stillVisible = teamEntries
                      .find((entry) => entry.team.id === next)
                      ?.projects.some((project) => project.id === projectId);
                    if (!stillVisible) {
                      setProjectId("");
                    }
                  }
                }}
              />
            </Field>
            <Field id="usage-project" label={TEXT.usage.projectLabel}>
              <Combobox
                id="usage-project"
                options={[
                  { value: "", label: TEXT.usage.allProjects },
                  ...projects.map((project) => ({ value: project.id, label: project.name })),
                ]}
                value={projectId}
                placeholder={TEXT.usage.allProjects}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.common.noMatch}
                onValueChange={setProjectId}
              />
            </Field>
            <Field id="usage-range" label={TEXT.usage.rangeLabel}>
              <NativeSelect
                id="usage-range"
                value={range}
                onChange={(event) => setRange(event.target.value as RangeKey)}
              >
                {(Object.keys(RANGES) as RangeKey[]).map((key) => (
                  <option key={key} value={key}>
                    {TEXT.usage.ranges[key]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>

          <div role="tablist" aria-label={TEXT.usage.tabsLabel} className="flex flex-wrap gap-2">
            {TABS.map((key) => (
              <Button
                key={key}
                type="button"
                role="tab"
                id={`usage-tab-${key}`}
                aria-selected={tab === key}
                aria-controls={`usage-panel-${key}`}
                variant={tab === key ? "primary" : "outline"}
                size="sm"
                onClick={() => setTab(key)}
              >
                {TEXT.usage.tabs[key]}
              </Button>
            ))}
          </div>

          {usage.loading ? <Loading rows={4} /> : null}
          {usage.error ? <ErrorBanner message={usage.error} onRetry={usage.reload} /> : null}
          {catalogError ? (
            <ErrorBanner
              message={catalogError}
              onRetry={() => {
                prices.reload();
                deployments.reload();
                routes.reload();
                credentials.reload();
              }}
            />
          ) : null}

          {!usage.loading && !usage.error ? (
            <div
              role="tabpanel"
              id={`usage-panel-${tab}`}
              aria-labelledby={`usage-tab-${tab}`}
              className="flex flex-col gap-6"
            >
              {tab === "overview" ? (
                <Overview
                  rows={rows}
                  totals={totals}
                  leader={leader}
                  ranked={ranked}
                  maxCost={maxCost}
                  catalog={catalog}
                />
              ) : null}
              {tab === "models" ? (
                <ModelsPanel models={models} prices={prices.data ?? []} catalog={catalog} canPrice={canPrice} />
              ) : null}
              {tab === "teams" ? (
                <TeamsPanel stats={teamsView} teamNames={teamNames} catalog={catalog} />
              ) : null}
              {tab === "detail" ? (
                <DetailPanel groups={groups} projectNames={projectNames} catalog={catalog} />
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function Overview({
  rows,
  totals,
  leader,
  ranked,
  maxCost,
  catalog,
}: {
  rows: UsageRow[];
  totals: ReturnType<typeof sumUsage>;
  leader: ModelStat | null;
  ranked: ModelStat[];
  maxCost: number;
  catalog: ReturnType<typeof catalogRefs>;
}) {
  const accounting = cacheAccounting(
    totals.cache_in_input_requests,
    totals.cache_beside_requests,
    totals.requests,
  );
  if (rows.length === 0) {
    return (
      <>
        <EmptyState>{TEXT.usage.empty}</EmptyState>
        <TypographyMuted className="mt-0">{TEXT.usage.emptyHint}</TypographyMuted>
      </>
    );
  }
  const cards: { label: string; value: string; logo?: string; hint?: string }[] = [
    { label: TEXT.usage.cards.requests, value: formatCount(totals.requests) },
    { label: TEXT.usage.cards.inputTokens, value: formatCount(totals.input_tokens) },
    { label: TEXT.usage.cards.outputTokens, value: formatCount(totals.output_tokens) },
    { label: TEXT.usage.cards.cost, value: costText(totals.cost_micro_usd) },
    {
      label: TEXT.usage.cards.cacheRead,
      value: cacheCard(
        totals.cache_read_tokens,
        cacheShare(totals.input_tokens, totals.cache_read_tokens, accounting),
      ),
    },
    {
      label: TEXT.usage.cards.cacheWrite,
      value: cacheCard(
        totals.cache_write_tokens,
        cacheShare(totals.input_tokens, totals.cache_write_tokens, accounting),
      ),
    },
    {
      label: TEXT.usage.cards.topModel,
      value: leader?.public_model ?? TEXT.common.dash,
      logo: leader?.public_model,
      hint: leader ? logoHint(leader.public_model, catalog) : undefined,
    },
  ];
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((card) => (
          <Card key={card.label} variant="outline" animated={false}>
            <CardHeader>
              <CardDescription>{card.label}</CardDescription>
              <CardTitle>
                {card.logo ? (
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <ModelLogo name={card.logo} hint={card.hint} />
                    <span className="truncate">{card.value}</span>
                  </span>
                ) : (
                  card.value
                )}
              </CardTitle>
            </CardHeader>
          </Card>
        ))}
      </div>
      <TypographyMuted className="mt-0">{TEXT.usage.cacheHint}</TypographyMuted>
      {totals.unpriced_requests > 0 ? (
        <TypographyMuted className="mt-0">
          {TEXT.usage.unpriced(formatCount(totals.unpriced_requests))}
        </TypographyMuted>
      ) : null}
      {ranked.length > 0 ? (
        <TokenChart
          rows={ranked.map((model) => {
            const parts = chartTokens(
              model.input_tokens,
              model.output_tokens,
              model.cache_read_tokens,
              cacheAccounting(model.cache_in_input_requests, model.cache_beside_requests, model.requests),
            );
            return {
              name: model.public_model,
              hint: logoHint(model.public_model, catalog),
              capability: model.capability,
              input: parts.input,
              output: parts.output,
              cache: parts.cache,
            };
          })}
        />
      ) : null}
      <div className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold">{TEXT.usage.topModels}</h2>
        {ranked.length === 0 ? <EmptyState>{TEXT.usage.noTopModel}</EmptyState> : null}
        {ranked.map((model) => (
          <div key={`${model.public_model}|${model.capability}`} className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="flex min-w-0 items-center gap-2">
                <ModelLogo name={model.public_model} hint={logoHint(model.public_model, catalog)} />
                <span className="truncate">
                  {model.public_model}
                  <span className="text-muted-foreground"> · {capabilityLabel(model.capability)}</span>
                </span>
              </span>
              <span>{costText(model.cost_micro_usd)}</span>
            </div>
            <div className="bg-muted h-2 overflow-hidden rounded-full" aria-hidden="true">
              <div
                className="bg-primary h-full"
                style={{
                  width:
                    maxCost > 0
                      ? `${Math.max(4, ((model.cost_micro_usd ?? 0) / maxCost) * 100)}%`
                      : "0%",
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function ModelsPanel({
  models,
  prices,
  catalog,
  canPrice,
}: {
  models: ModelStat[];
  prices: PriceRow[];
  catalog: ReturnType<typeof catalogRefs>;
  canPrice: boolean;
}) {
  const called = models.filter((model) => model.requests > 0 || (model.cost_micro_usd ?? 0) > 0);
  const quiet = models.filter(
    (model) => model.requests === 0 && (model.cost_micro_usd == null || model.cost_micro_usd === 0),
  );
  const ordered = [...called, ...quiet];
  if (ordered.length === 0 && prices.length === 0) {
    return (
      <>
        <EmptyState>{TEXT.usage.empty}</EmptyState>
        <TypographyMuted className="mt-0">{TEXT.usage.emptyHint}</TypographyMuted>
      </>
    );
  }
  return (
    <>
      {ordered.length > 0 ? (
        <Table animated={false}>
          <TableCaption>{TEXT.usage.modelsCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.usage.columns.model}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.usedFor}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.requests}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.inputTokens}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.outputTokens}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.cacheRead}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.cacheReadShare}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.cacheWriteShare}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.cost}</TableHead>
              {canPrice ? <TableHead scope="col">{TEXT.usage.columns.listInput}</TableHead> : null}
              {canPrice ? <TableHead scope="col">{TEXT.usage.columns.listOutput}</TableHead> : null}
              {canPrice ? <TableHead scope="col">{TEXT.usage.columns.listCacheRead}</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {ordered.map((model) => (
              <TableRow key={`${model.public_model}|${model.capability}`}>
                <TableCell>
                  <ModelName name={model.public_model} hint={logoHint(model.public_model, catalog)} />
                </TableCell>
                <TableCell>{capabilityLabel(model.capability)}</TableCell>
                <TableCell>{formatCount(model.requests)}</TableCell>
                <TableCell>{formatCount(model.input_tokens)}</TableCell>
                <TableCell>{formatCount(model.output_tokens)}</TableCell>
                <TableCell>{formatCount(model.cache_read_tokens)}</TableCell>
                <TableCell>{shareText(model.cache_read_share)}</TableCell>
                <TableCell>{shareText(model.cache_write_share)}</TableCell>
                <TableCell>{costText(model.cost_micro_usd)}</TableCell>
                {canPrice ? (
                  <TableCell>
                    {model.price_varies ? TEXT.usage.priceVaries : priceText(model.price?.input_micro_usd_per_mtok)}
                  </TableCell>
                ) : null}
                {canPrice ? (
                  <TableCell>
                    {model.price_varies ? TEXT.usage.priceVaries : priceText(model.price?.output_micro_usd_per_mtok)}
                  </TableCell>
                ) : null}
                {canPrice ? (
                  <TableCell>
                    {model.price_varies
                      ? TEXT.usage.priceVaries
                      : priceText(model.price?.cache_read_micro_usd_per_mtok)}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      {canPrice && prices.length > 0 ? <PriceTable prices={currentPrices(prices)} /> : null}
    </>
  );
}

function PriceTable({ prices }: { prices: PriceRow[] }) {
  const ranked = [...prices].sort((left, right) => {
    const provider = left.provider.localeCompare(right.provider);
    if (provider !== 0) {
      return provider;
    }
    return left.provider_model.localeCompare(right.provider_model);
  });
  return (
    <Table animated={false}>
      <TableCaption>{TEXT.usage.pricesCaption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{TEXT.usage.columns.provider}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.providerModel}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.usedFor}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.listInput}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.listOutput}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.listCacheRead}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.listCacheWrite}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody animated={false}>
        {ranked.map((price) => (
          <TableRow key={`${price.provider}|${price.provider_model}|${price.capability}|${price.effective_from}`}>
            <TableCell>{providerLabel(price.provider)}</TableCell>
            <TableCell>
              <span className="inline-flex items-center gap-2">
                <ModelLogo name={price.provider_model} />
                {price.provider_model}
              </span>
            </TableCell>
            <TableCell>{capabilityLabel(price.capability)}</TableCell>
            <TableCell>{priceText(price.input_micro_usd_per_mtok)}</TableCell>
            <TableCell>{priceText(price.output_micro_usd_per_mtok)}</TableCell>
            <TableCell>{priceText(price.cache_read_micro_usd_per_mtok)}</TableCell>
            <TableCell>{priceText(price.cache_write_micro_usd_per_mtok)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function TeamsPanel({
  stats,
  teamNames,
  catalog,
}: {
  stats: ReturnType<typeof teamStats>;
  teamNames: Map<string, string>;
  catalog: ReturnType<typeof catalogRefs>;
}) {
  if (stats.length === 0) {
    return <EmptyState>{TEXT.usage.emptyTeams}</EmptyState>;
  }
  return (
    <Table animated={false}>
      <TableCaption>{TEXT.usage.teamsCaption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{TEXT.usage.columns.team}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.requests}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.inputTokens}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.outputTokens}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.cacheReadShare}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.cost}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.share}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.topModel}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody animated={false}>
        {stats.map((team) => (
          <TableRow key={team.team_id}>
            <TableCell>{teamNames.get(team.team_id) ?? shortId(team.team_id)}</TableCell>
            <TableCell>{formatCount(team.requests)}</TableCell>
            <TableCell>{formatCount(team.input_tokens)}</TableCell>
            <TableCell>{formatCount(team.output_tokens)}</TableCell>
            <TableCell>{shareText(team.cache_read_share)}</TableCell>
            <TableCell>{costText(team.cost_micro_usd)}</TableCell>
            <TableCell>{shareText(team.share_of_cost)}</TableCell>
            <TableCell>
              {team.top_model ? (
                <ModelName name={team.top_model} hint={logoHint(team.top_model, catalog)} />
              ) : (
                TEXT.common.dash
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function DetailPanel({
  groups,
  projectNames,
  catalog,
}: {
  groups: ReturnType<typeof detailGroups>;
  projectNames: Map<string, string>;
  catalog: ReturnType<typeof catalogRefs>;
}) {
  if (groups.length === 0) {
    return (
      <>
        <EmptyState>{TEXT.usage.empty}</EmptyState>
        <TypographyMuted className="mt-0">{TEXT.usage.emptyHint}</TypographyMuted>
      </>
    );
  }
  return (
    <Table animated={false}>
      <TableCaption>{TEXT.usage.caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{TEXT.usage.columns.project}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.key}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.model}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.requests}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.inputTokens}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.outputTokens}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.cacheRead}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.cacheReadShare}</TableHead>
          <TableHead scope="col">{TEXT.usage.columns.cost}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody animated={false}>
        {groups.map((entry) => (
          <TableRow key={`${entry.project_id}|${entry.key_id}|${entry.public_model}`}>
            <TableCell>{projectNames.get(entry.project_id) ?? entry.project_id}</TableCell>
            <TableCell title={entry.key_id}>{shortId(entry.key_id)}</TableCell>
            <TableCell>
              <ModelName name={entry.public_model} hint={logoHint(entry.public_model, catalog)} />
            </TableCell>
            <TableCell>{formatCount(entry.requests)}</TableCell>
            <TableCell>{formatCount(entry.input_tokens)}</TableCell>
            <TableCell>{formatCount(entry.output_tokens)}</TableCell>
            <TableCell>{formatCount(entry.cache_read_tokens)}</TableCell>
            <TableCell>
              {shareText(
                cacheShare(
                  entry.input_tokens,
                  entry.cache_read_tokens,
                  cacheAccounting(entry.cache_in_input_requests, entry.cache_beside_requests, entry.requests),
                ),
              )}
            </TableCell>
            <TableCell>{costText(entry.cost_micro_usd)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
