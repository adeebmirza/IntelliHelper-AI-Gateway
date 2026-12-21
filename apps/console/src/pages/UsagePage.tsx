import { useMemo, useState } from "react";

import { useTeamsWithProjectsQuery, useUsageQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { useSession } from "../session";
import type { UsageRow } from "../types";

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
import { TypographyH2 } from "../ui-kit/components/ui/typography";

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

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, projectId));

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
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <TypographyH2 className="border-0 pb-0 text-2xl">Usage</TypographyH2>
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}

      <Field id="usage-project" label="Project">
        <NativeSelect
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
        </NativeSelect>
      </Field>
      <Field id="usage-range" label="Range">
        <NativeSelect
          id="usage-range"
          value={range}
          onChange={(event) => setRange(event.target.value as RangeKey)}
        >
          {(Object.keys(RANGES) as RangeKey[]).map((key) => (
            <option key={key} value={key}>
              {RANGES[key].label}
            </option>
          ))}
        </NativeSelect>
      </Field>

      {usage.loading ? <Loading rows={4} /> : null}
      {usage.error ? <ErrorBanner message={usage.error} onRetry={usage.reload} /> : null}
      {!usage.loading && !usage.error && groups.length === 0 ? (
        <EmptyState>No traffic in this range.</EmptyState>
      ) : null}
      {groups.length > 0 ? (
        <Table>
          <TableCaption>Usage by project, key, and model</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Project</TableHead>
              <TableHead scope="col">Key</TableHead>
              <TableHead scope="col">Model</TableHead>
              <TableHead scope="col">Requests</TableHead>
              <TableHead scope="col">Input tokens</TableHead>
              <TableHead scope="col">Output tokens</TableHead>
              <TableHead scope="col">Cost (micro-USD)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {groups.map((entry) => (
              <TableRow key={`${entry.project_id}|${entry.key_id}|${entry.public_model}`}>
                <TableCell>{projectNames.get(entry.project_id) ?? entry.project_id}</TableCell>
                <TableCell>{entry.key_id}</TableCell>
                <TableCell>{entry.public_model}</TableCell>
                <TableCell>{entry.requests}</TableCell>
                <TableCell>{entry.input_tokens}</TableCell>
                <TableCell>{entry.output_tokens}</TableCell>
                <TableCell>{entry.cost_micro_usd}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </section>
  );
}
