import { useMemo, useState } from "react";

import { api } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadTeamsWithProjects } from "../data";
import { useSession } from "../session";
import type { UsageRow } from "../types";
import { useAsync } from "../useAsync";

const RANGES = {
  all: { label: "All time", hours: null },
  day: { label: "Last 24 hours", hours: 24 },
  week: { label: "Last 7 days", hours: 24 * 7 },
} as const;

type RangeKey = keyof typeof RANGES;

interface Group {
  project_id: string;
  key_id: string;
  public_model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cost_micro_usd: number;
}

function group(rows: UsageRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = `${row.project_id}|${row.key_id}|${row.public_model}`;
    const existing = groups.get(key);
    if (existing) {
      existing.requests += row.requests;
      existing.input_tokens += row.input_tokens;
      existing.output_tokens += row.output_tokens;
      existing.cost_micro_usd += row.cost_micro_usd ?? 0;
    } else {
      groups.set(key, {
        project_id: row.project_id,
        key_id: row.key_id,
        public_model: row.public_model,
        requests: row.requests,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cost_micro_usd: row.cost_micro_usd ?? 0,
      });
    }
  }
  return [...groups.values()];
}

export function UsagePage() {
  const { orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [range, setRange] = useState<RangeKey>("all");

  const teams = useAsync(
    () => (orgId ? loadTeamsWithProjects(orgId) : Promise.resolve([])),
    [orgId],
  );
  const usage = useAsync(
    () => (orgId ? api.usage(orgId, projectId || undefined) : Promise.resolve({ rows: [] })),
    [orgId, projectId],
  );

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));

  const rows = useMemo(() => {
    const hours = RANGES[range].hours;
    const all = usage.data?.rows ?? [];
    if (hours === null) {
      return all;
    }
    const cutoff = Date.now() - hours * 3_600_000;
    return all.filter((row) => new Date(row.bucket_start).getTime() >= cutoff);
  }, [usage.data, range]);

  const groups = useMemo(() => group(rows), [rows]);

  return (
    <section>
      <h2>Usage</h2>
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}

      <Field id="usage-project" label="Project">
        <select
          id="usage-project"
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
        >
          <option value="">All projects</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </Field>
      <Field id="usage-range" label="Range">
        <select
          id="usage-range"
          value={range}
          onChange={(event) => setRange(event.target.value as RangeKey)}
        >
          {(Object.keys(RANGES) as RangeKey[]).map((key) => (
            <option key={key} value={key}>
              {RANGES[key].label}
            </option>
          ))}
        </select>
      </Field>

      {usage.loading ? <Loading rows={4} /> : null}
      {usage.error ? <ErrorBanner message={usage.error} onRetry={usage.reload} /> : null}
      {!usage.loading && !usage.error && groups.length === 0 ? (
        <EmptyState>No traffic in this range.</EmptyState>
      ) : null}
      {groups.length > 0 ? (
        <table>
          <caption>Usage by project, key, and model</caption>
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Key</th>
              <th scope="col">Model</th>
              <th scope="col">Requests</th>
              <th scope="col">Input tokens</th>
              <th scope="col">Output tokens</th>
              <th scope="col">Cost (micro-USD)</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((entry) => (
              <tr key={`${entry.project_id}|${entry.key_id}|${entry.public_model}`}>
                <td>{projectNames.get(entry.project_id) ?? entry.project_id}</td>
                <td>{entry.key_id}</td>
                <td>{entry.public_model}</td>
                <td>{entry.requests}</td>
                <td>{entry.input_tokens}</td>
                <td>{entry.output_tokens}</td>
                <td>{entry.cost_micro_usd}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
