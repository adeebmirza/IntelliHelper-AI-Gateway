import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { TokenChart, type TokenBar } from "../components/UsageChart";
import { ErrorBanner, Loading } from "../components/States";
import { TEXT } from "../constants";
import { cacheAccounting, chartTokens, sumUsage } from "../lib/analytics";
import { formatCount, formatUsdFromMicro } from "../lib/format";
import {
  useCredentialsQuery,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam, canReadUsage } from "../rbac";
import { useSession } from "../session";
import type { UsageRow } from "../types";
import { Badge } from "../ui-kit/components/ui/badge";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { CopyButton } from "../ui-kit/components/ui/copy-button";
import {
  BoxesIcon,
  CheckIcon,
  FolderIcon,
  KeyRoundIcon,
  ListIcon,
  SplitIcon,
  TableIcon,
  UsersIcon,
} from "../ui-kit/components/ui/icons";
import { TypographyInlineCode, TypographyMuted } from "../ui-kit/components/ui/typography";
import { cn } from "../ui-kit/lib/utils";

interface Step {
  title: string;
  detail: string;
  action: string;
  done: boolean;
  to: string;
}

export function HomePage() {
  const { me, orgId } = useSession();
  const usageFull = Boolean(me && orgId && allowsAnyTeam(me, "usage.read", orgId));
  const usageAllowed = Boolean(me && orgId && canReadUsage(me, orgId));
  const canCredentials = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));
  const canModels = Boolean(me && orgId && allowsAnyTeam(me, "deployment.read", orgId));
  const canKeys = Boolean(me && orgId && allowsAnyTeam(me, "key.read", orgId));
  const canRoutes = Boolean(me && orgId && allowsAnyTeam(me, "policy.read", orgId));
  const canProjects = Boolean(me && orgId && allowsAnyTeam(me, "project.read", orgId));
  const canTeams = Boolean(me && orgId && allowsAnyTeam(me, "team.read", orgId));
  const canLogs = Boolean(me && orgId && allowsAnyTeam(me, "request.read", orgId));
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const credentials = queryView(useCredentialsQuery(orgId, canCredentials));
  const routes = queryView(useRoutesQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, "", usageAllowed));

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const chatRoute = (routes.data ?? []).find((route) => route.capability === "text.chat");
  const rows = usage.data?.rows ?? [];
  const totals = sumUsage(rows);
  const bars = trafficBars(rows);
  const modelName = chatRoute?.public_model ?? TEXT.home.callModel.defaultModelName;
  const example = TEXT.home.callModel.example(modelName);
  const firstName = me?.name.trim().split(/\s+/)[0] ?? "";

  const steps: Step[] = [
    canCredentials
      ? {
          ...TEXT.home.steps[0],
          done: (credentials.data?.length ?? 0) > 0,
          to: "/providers",
        }
      : null,
    {
      ...TEXT.home.steps[1],
      done: (routes.data?.length ?? 0) > 0,
      to: "/models",
    },
    {
      ...TEXT.home.steps[2],
      done: usageFull && totals.requests > 0,
      to: "/keys",
    },
  ].filter((step) => step !== null);

  const loading = teams.loading || routes.loading || (canCredentials && credentials.loading);
  const error = teams.error ?? routes.error ?? (canCredentials ? credentials.error : null);
  const setupReady = steps.filter((step) => step.to !== "/keys").every((step) => step.done);
  const doneCount = steps.filter((step) => step.done).length;
  const finished = doneCount === steps.length;
  const nextIndex = steps.findIndex((step) => !step.done);
  const usageValue = !usageFull
    ? TEXT.common.dash
    : usage.loading
      ? TEXT.common.ellipsis
      : usage.error
        ? TEXT.common.dash
        : null;

  const shortcuts = [
    canModels
      ? {
          to: "/models",
          label: TEXT.layout.nav.links.models,
          detail: TEXT.home.shortcuts.models,
          icon: BoxesIcon,
        }
      : null,
    canKeys
      ? {
          to: "/keys",
          label: TEXT.layout.nav.links.apiKeys,
          detail: TEXT.home.shortcuts.keys,
          icon: KeyRoundIcon,
        }
      : null,
    canRoutes
      ? {
          to: "/routes",
          label: TEXT.layout.nav.links.routes,
          detail: TEXT.home.shortcuts.routes,
          icon: SplitIcon,
        }
      : null,
    usageAllowed
      ? {
          to: "/usage",
          label: TEXT.layout.nav.links.usage,
          detail: TEXT.home.shortcuts.analytics,
          icon: TableIcon,
        }
      : null,
    canProjects
      ? {
          to: "/projects",
          label: TEXT.layout.nav.links.projects,
          detail: TEXT.home.shortcuts.projects,
          icon: FolderIcon,
        }
      : null,
    canTeams
      ? {
          to: "/teams",
          label: TEXT.layout.nav.links.teams,
          detail: TEXT.home.shortcuts.teams,
          icon: UsersIcon,
        }
      : null,
    canLogs
      ? {
          to: "/logs",
          label: TEXT.layout.nav.links.logs,
          detail: TEXT.home.shortcuts.logs,
          icon: ListIcon,
        }
      : null,
  ].filter((link) => link !== null);

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-8">
      <PageHeader
        title={TEXT.home.header.title}
        description={
          firstName ? TEXT.home.header.namedDescription(firstName) : TEXT.home.header.description
        }
      />

      {loading ? <Loading rows={4} /> : null}
      {error ? (
        <ErrorBanner
          message={error}
          onRetry={() => {
            teams.reload();
            routes.reload();
            if (canCredentials) credentials.reload();
          }}
        />
      ) : null}
      {usageAllowed && usage.error ? (
        <ErrorBanner message={usage.error} onRetry={usage.reload} />
      ) : null}

      {!loading && !error ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" animated={false}>
              {TEXT.home.progress(doneCount, steps.length)}
            </Badge>
            {setupReady ? (
              <Badge variant="success" animated={false}>
                {TEXT.home.readyBadge}
              </Badge>
            ) : null}
          </div>

          {finished ? null : (
            <ol className="grid gap-3 md:grid-cols-3">
              {steps.map((step, index) => (
                <li key={step.title}>
                  <StepCard step={step} index={index} current={index === nextIndex} />
                </li>
              ))}
            </ol>
          )}

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Stat
              label={TEXT.home.cards.projects}
              value={formatCount(projects.length)}
              hint={TEXT.home.cards.projectsHint}
            />
            <Stat
              label={TEXT.home.cards.routedModels}
              value={formatCount(routes.data?.length ?? 0)}
              hint={TEXT.home.cards.routedModelsHint}
            />
            <Stat
              label={TEXT.home.cards.recordedRequests}
              value={usageValue ?? formatCount(totals.requests)}
              hint={usageFull ? TEXT.home.cards.recordedRequestsHint : TEXT.home.cards.unavailable}
            />
            <Stat
              label={TEXT.home.cards.tokens}
              value={
                usageValue ?? formatCount(totals.input_tokens + totals.output_tokens)
              }
              hint={usageFull ? TEXT.home.cards.tokensHint : TEXT.home.cards.unavailable}
            />
          </div>

          <div className="grid gap-3 lg:grid-cols-5">
            <Card variant="outline" animated={false} className="lg:col-span-3">
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <CardTitle className="text-base">{TEXT.home.callModel.title}</CardTitle>
                  <CopyButton
                    value={example}
                    variant="outline"
                    size="sm"
                    label={TEXT.home.callModel.copy}
                    className="shrink-0"
                  />
                </div>
                <CardDescription>
                  {setupReady
                    ? TEXT.home.callModel.readyDescription
                    : TEXT.home.callModel.notReadyDescription}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <Badge variant="outline" animated={false}>
                    {modelName}
                  </Badge>
                  <TypographyMuted className="mt-0 text-xs">{TEXT.home.callModel.endpoint}</TypographyMuted>
                </div>
                <pre className="overflow-auto rounded-xl bg-muted p-4 text-xs leading-6">
                  <code>{example}</code>
                </pre>
                <TypographyMuted className="mt-3">
                  <TypographyInlineCode>{TEXT.home.callModel.gatewayToken}</TypographyInlineCode>
                  {TEXT.home.callModel.afterGateway}{" "}
                  <TypographyInlineCode>{TEXT.home.callModel.apiKeyToken}</TypographyInlineCode>
                  {TEXT.home.callModel.afterApiKey}
                  {usageFull && totals.requests > 0 ? (
                    <>
                      {" "}
                      {TEXT.home.callModel.traffic(
                        formatCount(totals.input_tokens),
                        formatCount(totals.output_tokens),
                      )}
                    </>
                  ) : null}
                </TypographyMuted>
              </CardContent>
            </Card>

            <Card variant="outline" animated={false} className="lg:col-span-2">
              <CardHeader>
                <CardTitle className="text-base">{TEXT.home.activity.title}</CardTitle>
                <CardDescription>
                  {!usageAllowed
                    ? TEXT.home.activity.hidden
                    : totals.cost_micro_usd == null
                      ? TEXT.home.activity.range
                      : TEXT.home.activity.spent(formatUsdFromMicro(totals.cost_micro_usd))}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-4">
                {usageFull && usage.loading ? (
                  <TypographyMuted className="mt-0">{TEXT.common.ellipsis}</TypographyMuted>
                ) : null}
                {usageFull && !usage.loading && bars.length > 0 ? <TokenChart rows={bars} /> : null}
                {usageFull && !usage.loading && !usage.error && bars.length === 0 ? (
                  <TypographyMuted className="mt-0">{TEXT.home.activity.empty}</TypographyMuted>
                ) : null}
                {usageAllowed ? (
                  <Button asChild variant="outline" size="sm" className="mt-auto w-fit">
                    <Link to="/usage">{TEXT.home.activity.open}</Link>
                  </Button>
                ) : null}
              </CardContent>
            </Card>
          </div>

          {finished ? (
            <ul className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {steps.map((step) => (
                <li key={step.title}>
                  <Link
                    to={step.to}
                    className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1.5 text-sm hover:bg-muted"
                  >
                    <CheckIcon className="size-3.5" />
                    {step.title}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}

          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold">{TEXT.home.shortcuts.title}</h3>
            <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {shortcuts.map((link) => (
                <li key={link.to}>
                  <Link
                    to={link.to}
                    className="flex h-full items-start gap-3 rounded-[1.25rem] border border-border p-4 transition-colors hover:bg-muted"
                  >
                    <span className="bg-muted flex size-9 shrink-0 items-center justify-center rounded-xl [&_svg]:size-4">
                      <link.icon />
                    </span>
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className="text-sm font-semibold">{link.label}</span>
                      <span className="text-muted-foreground text-sm leading-5">{link.detail}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </>
      ) : null}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <Card variant="outline" animated={false}>
      <CardHeader className="gap-2">
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-3xl tabular-nums">{value}</CardTitle>
        <TypographyMuted className="mt-0 text-xs">{hint}</TypographyMuted>
      </CardHeader>
    </Card>
  );
}

function StepCard({ step, index, current }: { step: Step; index: number; current: boolean }) {
  return (
    <Card
      variant="outline"
      animated={false}
      aria-current={current ? "step" : undefined}
      className={cn("h-full", current && "border-primary/50")}
    >
      <CardHeader className="h-full gap-4">
        <div className="flex items-center justify-between gap-2">
          <span
            className={cn(
              "flex size-8 items-center justify-center rounded-full text-sm font-semibold",
              step.done &&
                "bg-[color-mix(in_oklch,oklch(0.62_0.17_145)_16%,transparent)] text-[color-mix(in_oklch,oklch(0.45_0.17_145)_90%,var(--foreground))]",
              current && "bg-primary text-primary-foreground",
              !step.done && !current && "bg-muted text-muted-foreground",
            )}
          >
            {step.done ? <CheckIcon className="size-4" /> : index + 1}
          </span>
          <Badge
            variant={step.done ? "success" : current ? "default" : "secondary"}
            animated={false}
          >
            {step.done ? TEXT.home.status.done : current ? TEXT.home.status.next : TEXT.home.status.waiting}
          </Badge>
        </div>
        <div className="flex flex-1 flex-col gap-1">
          <CardTitle className="text-base">{step.title}</CardTitle>
          <TypographyMuted className="mt-0">{step.detail}</TypographyMuted>
        </div>
        <Button asChild variant={current ? "primary" : "outline"} size="sm" className="w-fit">
          <Link to={step.to}>{step.done ? TEXT.home.status.open : step.action}</Link>
        </Button>
      </CardHeader>
    </Card>
  );
}

function trafficBars(rows: UsageRow[]): TokenBar[] {
  const groups = new Map<string, UsageRow[]>();
  for (const row of rows) {
    const current = groups.get(row.public_model);
    if (current) {
      current.push(row);
    } else {
      groups.set(row.public_model, [row]);
    }
  }
  const ranked = [...groups.entries()].map(([name, group]) => {
    const totals = sumUsage(group);
    const parts = chartTokens(
      totals.input_tokens,
      totals.output_tokens,
      totals.cache_read_tokens,
      cacheAccounting(
        totals.cache_in_input_requests,
        totals.cache_beside_requests,
        totals.requests,
      ),
    );
    return {
      name,
      capability: group[0]?.capability ?? "text.chat",
      input: parts.input,
      output: parts.output,
      cache: parts.cache,
      total: parts.total,
      requests: totals.requests,
    };
  });
  ranked.sort((left, right) => right.total - left.total || right.requests - left.requests);
  return ranked.slice(0, 5).map((row) => ({
    name: row.name,
    capability: row.capability,
    input: row.input,
    output: row.output,
    cache: row.cache,
  }));
}
