import { useState } from "react";

import { useRequestsQuery, useScopeCatalogQuery } from "../lib/query/hooks/resources";
import { infiniteView, queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { formatWhen, shortId } from "../lib/format";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

import { Badge } from "../ui-kit/components/ui/badge";
import { Button } from "../ui-kit/components/ui/button";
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

export function LogsPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "request.read", orgId));
  const catalog = queryView(useScopeCatalogQuery(orgId, canRead));
  const page = infiniteView(useRequestsQuery(orgId, projectId, canRead));

  const projects = catalog.data?.projects ?? [];
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const rows = page.data?.pages.flatMap((entry) => entry.requests) ?? [];

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title="Logs"
        description="One row for each gateway request. This list shows status and timing, not the prompt or the reply."
      />
      {!canRead ? (
        <EmptyState>You do not have permission to read request metadata.</EmptyState>
      ) : (
        <>
          <TypographyMuted className="mt-0">
            Metadata only. Request and response bodies are never shown here.
          </TypographyMuted>

          {catalog.error ? (
            <ErrorBanner message={catalog.error} onRetry={catalog.reload} />
          ) : null}

          <Field id="logs-project" label="Project">
            <NativeSelect
              id="logs-project"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {`${project.name} (${project.environment})`}
                </option>
              ))}
            </NativeSelect>
          </Field>

          {page.loading ? <Loading rows={4} /> : null}
          {page.error ? <ErrorBanner message={page.error} onRetry={page.reload} /> : null}
          {page.olderError ? (
            <ErrorBanner message={page.olderError} onRetry={page.loadOlder} />
          ) : null}
          {!page.loading && !page.error && rows.length === 0 ? (
            <>
              <EmptyState>Logging is on, nothing recorded.</EmptyState>
              <TypographyMuted className="mt-0">
                A successful or failed model call shows up here after the gateway finishes it. Refresh if you just sent one.
              </TypographyMuted>
            </>
          ) : null}

          {rows.length > 0 ? (
            <div className="w-full">
              <Table>
                <TableCaption>Request metadata for this organization</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Time</TableHead>
                    <TableHead scope="col">Project</TableHead>
                    <TableHead scope="col">Model</TableHead>
                    <TableHead scope="col">Status</TableHead>
                    <TableHead scope="col">Latency</TableHead>
                    <TableHead scope="col">Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.request_id}>
                      <TableCell>{formatWhen(row.created_at)}</TableCell>
                      <TableCell>{projectNames.get(row.project_id) ?? row.project_id}</TableCell>
                      <TableCell>{row.public_model ?? "—"}</TableCell>
                      <TableCell>
                        <Badge variant={row.status === "ok" ? "default" : "destructive"}>{row.status}</Badge>
                      </TableCell>
                      <TableCell>{row.latency_ms == null ? "—" : `${row.latency_ms} ms`}</TableCell>
                      <TableCell>
                        <details>
                          <summary className="cursor-pointer text-sm">More</summary>
                          <div className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
                            <span>Request {row.request_id}</span>
                            <span title={row.key_id}>Key {shortId(row.key_id)}</span>
                            <span>Path {row.route}</span>
                            <span>HTTP {row.http_status ?? "—"}</span>
                            <span>First byte {row.ttfb_ms ?? "—"} ms</span>
                            <span>{row.stream ? "Streamed" : "Not streamed"}</span>
                            <span>Error {row.error_code ?? "—"}</span>
                            <span>{row.body_object_key ? "Body retained" : "Body not stored"}</span>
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
              {page.loadingOlder ? "Loading older…" : "Load older"}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
