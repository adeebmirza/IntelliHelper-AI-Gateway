import { useMemo, useState } from "react";

import { useTeamsWithProjectsQuery, useUsageQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { TEXT } from "../constants";
import { formatCount, formatUsdFromMicro, shortId } from "../lib/format";
import { canReadUsage } from "../rbac";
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
import { Card, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

const RANGES = {
  all: { hours: null },
  day: { hours: 24 },
  week: { hours: 24 * 7 },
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
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [range, setRange] = useState<RangeKey>("all");
  const usageAllowed = Boolean(me && orgId && canReadUsage(me, orgId));

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const usage = queryView(useUsageQuery(orgId, projectId, usageAllowed));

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
      <PageHeader title={TEXT.usage.header.title} description={TEXT.usage.header.description} />
      {!usageAllowed ? <EmptyState>{TEXT.usage.noPermission}</EmptyState> : null}
      {usageAllowed && teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {usageAllowed ? (<>

      <Field id="usage-project" label={TEXT.usage.projectLabel}>
        <NativeSelect
          id="usage-project"
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
        >
          <option value="">{TEXT.usage.allProjects}</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </NativeSelect>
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

      {usage.loading ? <Loading rows={4} /> : null}
      {usage.error ? <ErrorBanner message={usage.error} onRetry={usage.reload} /> : null}
      {!usage.loading && !usage.error && groups.length === 0 ? (
        <>
          <EmptyState>{TEXT.usage.empty}</EmptyState>
          <TypographyMuted className="mt-0">{TEXT.usage.emptyHint}</TypographyMuted>
        </>
      ) : null}
      {groups.length > 0 ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.usage.cards.requests}</CardDescription>
                <CardTitle>{formatCount(groups.reduce((sum, entry) => sum + entry.requests, 0))}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.usage.cards.inputTokens}</CardDescription>
                <CardTitle>{formatCount(groups.reduce((sum, entry) => sum + entry.input_tokens, 0))}</CardTitle>
              </CardHeader>
            </Card>
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardDescription>{TEXT.usage.cards.outputTokens}</CardDescription>
                <CardTitle>{formatCount(groups.reduce((sum, entry) => sum + entry.output_tokens, 0))}</CardTitle>
              </CardHeader>
            </Card>
          </div>
        <Table>
          <TableCaption>{TEXT.usage.caption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.usage.columns.project}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.key}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.model}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.requests}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.inputTokens}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.outputTokens}</TableHead>
              <TableHead scope="col">{TEXT.usage.columns.cost}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {groups.map((entry) => (
              <TableRow key={`${entry.project_id}|${entry.key_id}|${entry.public_model}`}>
                <TableCell>{projectNames.get(entry.project_id) ?? entry.project_id}</TableCell>
                <TableCell title={entry.key_id}>{shortId(entry.key_id)}</TableCell>
                <TableCell>{entry.public_model}</TableCell>
                <TableCell>{formatCount(entry.requests)}</TableCell>
                <TableCell>{formatCount(entry.input_tokens)}</TableCell>
                <TableCell>{formatCount(entry.output_tokens)}</TableCell>
                <TableCell>{formatUsdFromMicro(entry.cost_micro_usd)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        </>
      ) : null}
      </>) : null}
    </section>
  );
}
