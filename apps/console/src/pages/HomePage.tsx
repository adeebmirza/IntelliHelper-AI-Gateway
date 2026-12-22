import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ErrorBanner, Loading } from "../components/States";
import { formatCount } from "../lib/format";
import {
  useCredentialsQuery,
  useDeploymentsQuery,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { useSession } from "../session";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { TypographyInlineCode, TypographyMuted } from "../ui-kit/components/ui/typography";

export function HomePage() {
  const { orgId } = useSession();
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, ""));

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const chatRoute = (routes.data ?? []).find((route) => route.capability === "text.chat");
  const rows = usage.data?.rows ?? [];
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const inputTokens = rows.reduce((sum, row) => sum + row.input_tokens, 0);
  const outputTokens = rows.reduce((sum, row) => sum + row.output_tokens, 0);

  const steps = [
    {
      title: "Connect a provider",
      detail: "Save the API key and base URL for OpenAI, Anthropic, or another compatible API.",
      done: (credentials.data?.length ?? 0) > 0,
      to: "/providers",
      action: "Add a provider",
    },
    {
      title: "Add the upstream models",
      detail: "Name each model that provider can serve, such as a chat or embeddings model.",
      done: (deployments.data?.length ?? 0) > 0,
      to: "/models",
      action: "Add a model",
    },
    {
      title: "Publish a route",
      detail: "Choose the model name your app sends, and which upstream model answers it.",
      done: (routes.data?.length ?? 0) > 0,
      to: "/routes",
      action: "Publish a route",
    },
    {
      title: "Issue an API key",
      detail: "Your app sends this key to the gateway. The secret is shown only once.",
      done: requests > 0,
      to: "/keys",
      action: "Issue an API key",
    },
  ];

  const loading = teams.loading || credentials.loading || deployments.loading || routes.loading;
  const error = teams.error ?? credentials.error ?? deployments.error ?? routes.error;
  const ready = steps.slice(0, 3).every((step) => step.done);

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title="Get started"
        description="Apps call this gateway. You decide which provider answers each model name, then watch usage and logs from here."
      />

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

      {!loading && !error ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>Projects</CardDescription>
                <CardTitle>{formatCount(projects.length)}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>Routed models</CardDescription>
                <CardTitle>{formatCount(routes.data?.length ?? 0)}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>Recorded requests</CardDescription>
                <CardTitle>{usage.loading ? "…" : formatCount(requests)}</CardTitle>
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
                        Step {index + 1}
                        {step.done ? " · Done" : ""}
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
              <CardTitle className="text-base">Call a model</CardTitle>
              <CardDescription>
                {ready
                  ? "Send the request to the gateway, not to the provider. Use a key from API keys."
                  : "Finish the first three steps, then your app can call the gateway like this."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-auto rounded-xl bg-muted p-4 text-xs leading-6">
                <code>{`curl "$GATEWAY/v1/chat/completions" \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${chatRoute?.public_model ?? "your-model-name"}",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'`}</code>
              </pre>
              <TypographyMuted className="mt-3">
                <TypographyInlineCode>$GATEWAY</TypographyInlineCode> is the gateway address, separate from this console.{" "}
                <TypographyInlineCode>$API_KEY</TypographyInlineCode> is the secret shown when you issue a key.
                {requests > 0 ? (
                  <>
                    {" "}
                    Traffic so far: {formatCount(inputTokens)} input tokens and {formatCount(outputTokens)} output tokens.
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
