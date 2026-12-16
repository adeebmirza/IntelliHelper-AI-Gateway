import { useEffect, useState } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadScopeCatalog } from "../data";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import type { RequestMetadata } from "../types";
import { useAsync } from "../useAsync";

const PAGE_SIZE = 100;

export function LogsPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [older, setOlder] = useState<RequestMetadata[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "request.read", orgId));

  const catalog = useAsync(
    () =>
      orgId && canRead
        ? loadScopeCatalog(orgId)
        : Promise.resolve({ teams: [], projects: [], keys: [] }),
    [orgId, canRead],
  );

  const page = useAsync(
    () =>
      orgId && canRead
        ? api.requests(orgId, { limit: PAGE_SIZE, project_id: projectId || undefined })
        : Promise.resolve(null),
    [orgId, canRead, projectId],
  );

  useEffect(() => {
    setOlder([]);
    setNextBefore(page.data?.next_before ?? null);
    setOlderError(null);
  }, [page.data]);

  async function loadOlder() {
    if (!orgId || !nextBefore) {
      return;
    }
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const next = await api.requests(orgId, {
        limit: PAGE_SIZE,
        project_id: projectId || undefined,
        before: nextBefore,
      });
      setOlder((current) => [...current, ...next.requests]);
      setNextBefore(next.next_before);
    } catch (err) {
      setOlderError(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  }

  const projects = catalog.data?.projects ?? [];
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const rows = [...(page.data?.requests ?? []), ...older];

  return (
    <section>
      <h2>Logs</h2>
      {!canRead ? (
        <EmptyState>You do not have permission to read request metadata.</EmptyState>
      ) : (
        <>
          <p className="hint">
            Metadata only. Request and response bodies are never shown here.
          </p>

          {catalog.error ? (
            <ErrorBanner message={catalog.error} onRetry={catalog.reload} />
          ) : null}

          <Field id="logs-project" label="Project">
            <select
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
            </select>
          </Field>

          {page.loading ? <Loading rows={4} /> : null}
          {page.error ? <ErrorBanner message={page.error} onRetry={page.reload} /> : null}
          {olderError ? (
            <ErrorBanner message={olderError} onRetry={() => void loadOlder()} />
          ) : null}
          {!page.loading && !page.error && rows.length === 0 ? (
            <EmptyState>Logging is on, nothing recorded.</EmptyState>
          ) : null}

          {rows.length > 0 ? (
            <div className="table-scroll">
              <table>
                <caption>Request metadata for this organization</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Request id</th>
                    <th scope="col">Project</th>
                    <th scope="col">Key</th>
                    <th scope="col">Route</th>
                    <th scope="col">Model</th>
                    <th scope="col">Status</th>
                    <th scope="col">HTTP status</th>
                    <th scope="col">Latency (ms)</th>
                    <th scope="col">TTFB (ms)</th>
                    <th scope="col">Stream</th>
                    <th scope="col">Error code</th>
                    <th scope="col">Body</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.request_id}>
                      <td>{row.created_at}</td>
                      <td>{row.request_id}</td>
                      <td>{projectNames.get(row.project_id) ?? row.project_id}</td>
                      <td>{row.key_id}</td>
                      <td>{row.route}</td>
                      <td>{row.public_model ?? "—"}</td>
                      <td>{row.status}</td>
                      <td>{row.http_status ?? "—"}</td>
                      <td>{row.latency_ms ?? "—"}</td>
                      <td>{row.ttfb_ms ?? "—"}</td>
                      <td>{row.stream ? "yes" : "no"}</td>
                      <td>{row.error_code ?? "—"}</td>
                      <td>{row.body_object_key ? "retained" : "not retained"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {nextBefore ? (
            <button
              type="button"
              className="pager"
              onClick={() => void loadOlder()}
              disabled={loadingOlder}
            >
              {loadingOlder ? "Loading older…" : "Load older"}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
