import { useState } from "react";

import { useRequestsQuery, useScopeCatalogQuery } from "../lib/query/hooks/resources";
import { infiniteView, queryView } from "../lib/query/view";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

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
import {
  TypographyH2,
  TypographyMuted,
} from "../ui-kit/components/ui/typography";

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
      <TypographyH2 className="border-0 pb-0 text-2xl">Logs</TypographyH2>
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
            <EmptyState>Logging is on, nothing recorded.</EmptyState>
          ) : null}

          {rows.length > 0 ? (
            <div className="w-full">
              <Table>
                <TableCaption>Request metadata for this organization</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Time</TableHead>
                    <TableHead scope="col">Request id</TableHead>
                    <TableHead scope="col">Project</TableHead>
                    <TableHead scope="col">Key</TableHead>
                    <TableHead scope="col">Route</TableHead>
                    <TableHead scope="col">Model</TableHead>
                    <TableHead scope="col">Status</TableHead>
                    <TableHead scope="col">HTTP status</TableHead>
                    <TableHead scope="col">Latency (ms)</TableHead>
                    <TableHead scope="col">TTFB (ms)</TableHead>
                    <TableHead scope="col">Stream</TableHead>
                    <TableHead scope="col">Error code</TableHead>
                    <TableHead scope="col">Body</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.request_id}>
                      <TableCell>{row.created_at}</TableCell>
                      <TableCell>{row.request_id}</TableCell>
                      <TableCell>{projectNames.get(row.project_id) ?? row.project_id}</TableCell>
                      <TableCell>{row.key_id}</TableCell>
                      <TableCell>{row.route}</TableCell>
                      <TableCell>{row.public_model ?? "—"}</TableCell>
                      <TableCell>{row.status}</TableCell>
                      <TableCell>{row.http_status ?? "—"}</TableCell>
                      <TableCell>{row.latency_ms ?? "—"}</TableCell>
                      <TableCell>{row.ttfb_ms ?? "—"}</TableCell>
                      <TableCell>{row.stream ? "yes" : "no"}</TableCell>
                      <TableCell>{row.error_code ?? "—"}</TableCell>
                      <TableCell>{row.body_object_key ? "retained" : "not retained"}</TableCell>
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
