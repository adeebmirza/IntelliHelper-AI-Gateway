import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ErrorBanner, Loading } from "../components/States";
import { TEXT } from "../constants";
import { formatCount } from "../lib/format";
import {
  useCredentialsQuery,
  useDeploymentsQuery,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { canReadUsage } from "../rbac";
import { useSession } from "../session";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { TypographyInlineCode, TypographyMuted } from "../ui-kit/components/ui/typography";

export function HomePage() {
  const { me, orgId } = useSession();
  const usageAllowed = Boolean(me && orgId && canReadUsage(me, orgId));
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, "", usageAllowed));

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const chatRoute = (routes.data ?? []).find((route) => route.capability === "text.chat");
  const rows = usage.data?.rows ?? [];
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const inputTokens = rows.reduce((sum, row) => sum + row.input_tokens, 0);
  const outputTokens = rows.reduce((sum, row) => sum + row.output_tokens, 0);

  const steps = [
    {
      ...TEXT.home.steps[0],
      done: (credentials.data?.length ?? 0) > 0,
      to: "/providers",
    },
    {
      ...TEXT.home.steps[1],
      done: (deployments.data?.length ?? 0) > 0,
      to: "/models",
    },
    {
      ...TEXT.home.steps[2],
      done: (routes.data?.length ?? 0) > 0,
      to: "/routes",
    },
    {
      ...TEXT.home.steps[3],
      done: requests > 0,
      to: "/keys",
    },
  ];

  const loading = teams.loading || credentials.loading || deployments.loading || routes.loading;
  const error = teams.error ?? credentials.error ?? deployments.error ?? routes.error;
  const ready = steps.slice(0, 3).every((step) => step.done);

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader title={TEXT.home.header.title} description={TEXT.home.header.description} />

      {loading ? <Loading rows={4} /> : null}
      {error ? (
        <ErrorBanner
          message={error}
          onRetry={() => {
            teams.reload();
            credentials.reload();
            deployments.reload();
            routes.reload();
          }}
        />
      ) : null}
      {usageAllowed && usage.error ? (
        <ErrorBanner message={usage.error} onRetry={usage.reload} />
      ) : null}

      {!loading && !error ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.home.cards.projects}</CardDescription>
                <CardTitle>{formatCount(projects.length)}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.home.cards.routedModels}</CardDescription>
                <CardTitle>{formatCount(routes.data?.length ?? 0)}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.home.cards.recordedRequests}</CardDescription>
                <CardTitle>
                  {!usageAllowed
                    ? TEXT.common.dash
                    : usage.loading
                      ? TEXT.common.ellipsis
                      : formatCount(requests)}
                </CardTitle>
              </CardHeader>
            </Card>
          </div>

          <ol className="grid gap-3">
            {steps.map((step, index) => (
              <li key={step.title}>
                <Card variant="outline" animated={false}>
                  <CardHeader className="flex-row items-start justify-between gap-4">
                    <div className="flex flex-col gap-1">
                      <CardDescription>
                        {TEXT.home.stepNumber(index)}
                        {step.done ? TEXT.home.stepDoneSuffix : ""}
                      </CardDescription>
                      <CardTitle className="text-base">{step.title}</CardTitle>
                      <TypographyMuted className="mt-0">{step.detail}</TypographyMuted>
                    </div>
                    <Button asChild variant={step.done ? "outline" : "primary"} size="sm">
                      <Link to={step.to}>{step.action}</Link>
                    </Button>
                  </CardHeader>
                </Card>
              </li>
            ))}
          </ol>

          <Card variant="outline" animated={false}>
            <CardHeader>
              <CardTitle className="text-base">{TEXT.home.callModel.title}</CardTitle>
              <CardDescription>
                {ready
                  ? TEXT.home.callModel.readyDescription
                  : TEXT.home.callModel.notReadyDescription}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-auto rounded-xl bg-muted p-4 text-xs leading-6">
                <code>
                  {TEXT.home.callModel.example(
                    chatRoute?.public_model ?? TEXT.home.callModel.defaultModelName,
                  )}
                </code>
              </pre>
              <TypographyMuted className="mt-3">
                <TypographyInlineCode>{TEXT.home.callModel.gatewayToken}</TypographyInlineCode>
                {TEXT.home.callModel.afterGateway}{" "}
                <TypographyInlineCode>{TEXT.home.callModel.apiKeyToken}</TypographyInlineCode>
                {TEXT.home.callModel.afterApiKey}
                {requests > 0 ? (
                  <>
                    {" "}
                    {TEXT.home.callModel.traffic(formatCount(inputTokens), formatCount(outputTokens))}
                  </>
                ) : null}
              </TypographyMuted>
            </CardContent>
          </Card>
        </>
      ) : null}
    </section>
  );
}
