import { useState } from "react";

import { useDeploymentsQuery, useRequestsQuery, useRoutesQuery, useScopeCatalogQuery } from "../lib/query/hooks/resources";
import { infiniteView, queryView } from "../lib/query/view";
import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { TEXT } from "../constants";
import { formatWhen, shortId } from "../lib/format";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

import { Badge } from "../ui-kit/components/ui/badge";
import { Button } from "../ui-kit/components/ui/button";
import { Combobox } from "../ui-kit/components/ui/combobox";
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

export function LogsPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "request.read", orgId));
  const canDeployments = Boolean(me && orgId && allowsAnyTeam(me, "deployment.read", orgId));
  const canRoutes = Boolean(me && orgId && allowsAnyTeam(me, "policy.read", orgId));
  const catalog = queryView(useScopeCatalogQuery(orgId, canRead));
  const deployments = queryView(useDeploymentsQuery(orgId, canRead && canDeployments));
  const routes = queryView(useRoutesQuery(orgId, canRead && canRoutes));
  const page = infiniteView(useRequestsQuery(orgId, projectId, canRead));
  const hintByName = new Map<string, string>();
  for (const route of routes.data ?? []) {
    const deployment = (deployments.data ?? []).find((item) => item.id === route.targets[0]?.deployment_id);
    if (deployment && deployment.provider_model !== route.public_model) {
      hintByName.set(route.public_model, deployment.provider_model);
    }
  }

  const projects = catalog.data?.projects ?? [];
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const rows = page.data?.pages.flatMap((entry) => entry.requests) ?? [];

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader title={TEXT.logs.header.title} description={TEXT.logs.header.description} />
      {!canRead ? (
        <EmptyState>{TEXT.logs.noPermission}</EmptyState>
      ) : (
        <>
          <TypographyMuted className="mt-0">{TEXT.logs.metadataNote}</TypographyMuted>

          {catalog.error ? (
            <ErrorBanner message={catalog.error} onRetry={catalog.reload} />
          ) : null}

          <Field id="logs-project" label={TEXT.logs.projectLabel}>
            <Combobox
              id="logs-project"
              options={[
                { value: "", label: TEXT.logs.allProjects },
                ...projects.map((project) => ({
                  value: project.id,
                  label: TEXT.logs.projectOption(project.name, project.environment),
                })),
              ]}
              value={projectId}
              placeholder={TEXT.logs.allProjects}
              searchPlaceholder={TEXT.common.search}
              emptyMessage={TEXT.common.noMatch}
              onValueChange={setProjectId}
            />
          </Field>

          {page.loading ? <Loading rows={4} /> : null}
          {page.error ? <ErrorBanner message={page.error} onRetry={page.reload} /> : null}
          {page.olderError ? (
            <ErrorBanner message={page.olderError} onRetry={page.loadOlder} />
          ) : null}
          {!page.loading && !page.error && rows.length === 0 ? (
            <>
              <EmptyState>{TEXT.logs.empty}</EmptyState>
              <TypographyMuted className="mt-0">{TEXT.logs.emptyHint}</TypographyMuted>
            </>
          ) : null}

          {rows.length > 0 ? (
            <div className="w-full">
              <Table>
                <TableCaption>{TEXT.logs.caption}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{TEXT.logs.columns.time}</TableHead>
                    <TableHead scope="col">{TEXT.logs.columns.project}</TableHead>
                    <TableHead scope="col">{TEXT.logs.columns.model}</TableHead>
                    <TableHead scope="col">{TEXT.logs.columns.status}</TableHead>
                    <TableHead scope="col">{TEXT.logs.columns.latency}</TableHead>
                    <TableHead scope="col">{TEXT.logs.columns.details}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.request_id}>
                      <TableCell>{formatWhen(row.created_at)}</TableCell>
                      <TableCell>{projectNames.get(row.project_id) ?? row.project_id}</TableCell>
                      <TableCell>
                        {row.public_model ? (
                          <span className="inline-flex items-center gap-2">
                            <ModelLogo name={row.public_model} hint={hintByName.get(row.public_model)} />
                            {row.public_model}
                          </span>
                        ) : (
                          TEXT.logs.placeholder
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant={row.status === "ok" ? "default" : "destructive"}>{row.status}</Badge>
                      </TableCell>
                      <TableCell>
                        {row.latency_ms == null ? TEXT.logs.placeholder : TEXT.logs.latency(row.latency_ms)}
                      </TableCell>
                      <TableCell>
                        <details>
                          <summary className="cursor-pointer text-sm">{TEXT.logs.more}</summary>
                          <div className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
                            <span>{TEXT.logs.request(row.request_id)}</span>
                            <span title={row.key_id}>{TEXT.logs.key(shortId(row.key_id))}</span>
                            <span>{TEXT.logs.path(row.route)}</span>
                            <span>{TEXT.logs.http(row.http_status ?? TEXT.logs.placeholder)}</span>
                            <span>
                              {TEXT.logs.firstByte(row.ttfb_ms ?? TEXT.logs.placeholder)}
                            </span>
                            <span>{row.stream ? TEXT.logs.streamed : TEXT.logs.notStreamed}</span>
                            <span>{TEXT.logs.error(row.error_code ?? TEXT.logs.placeholder)}</span>
                            <span>{row.body_object_key ? TEXT.logs.bodyRetained : TEXT.logs.bodyNotStored}</span>
                          </div>
                        </details>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}

          {page.hasOlder ? (
            <Button
              type="button"
              variant="outline" size="sm"
              onClick={page.loadOlder}
              disabled={page.loadingOlder}
            >
              {page.loadingOlder ? TEXT.logs.loadingOlder : TEXT.logs.loadOlder}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
