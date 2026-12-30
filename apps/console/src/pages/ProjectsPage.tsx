import { useState } from "react";
import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ProjectCreateDialog } from "../components/ProjectCreateDialog";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { TEXT } from "../constants";
import { useRoutesQuery, useTeamsWithProjectsQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows, allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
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

function environmentLabel(environment: string): string {
  return environment === "production"
    ? TEXT.projects.environmentProductionShort
    : TEXT.projects.environmentDevelopmentShort;
}

export function ProjectsPage() {
  const { me, orgId } = useSession();
  const [teamId, setTeamId] = useState("");
  const [creating, setCreating] = useState(false);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const canReadRoutes = Boolean(me && orgId && allowsAnyTeam(me, "policy.read", orgId));
  const routes = queryView(useRoutesQuery(orgId, canReadRoutes));
  const severalTeams = (teams.data?.length ?? 0) > 1;
  const activeTeamId = teamId || (teams.data?.length === 1 ? (teams.data[0]?.team.id ?? "") : "");
  const selected = teams.data?.find((entry) => entry.team.id === activeTeamId) ?? null;
  const creatable = (teams.data ?? []).filter((entry) =>
    Boolean(me && orgId && allows(me, "project.create", { orgId, teamId: entry.team.id })),
  );
  const createTeams = (activeTeamId
    ? creatable.filter((entry) => entry.team.id === activeTeamId)
    : creatable
  ).map((entry) => ({ id: entry.team.id, name: entry.team.name }));

  const rows = (
    selected
      ? selected.projects.map((project) => ({ team: selected.team, project }))
      : (teams.data ?? []).flatMap((entry) => entry.projects.map((project) => ({ team: entry.team, project })))
  ).sort(
    (left, right) =>
      left.team.name.localeCompare(right.team.name) || left.project.name.localeCompare(right.project.name),
  );
  const modelCounts = new Map<string, number>();
  for (const route of routes.data ?? []) {
    modelCounts.set(route.project_id, (modelCounts.get(route.project_id) ?? 0) + 1);
  }
  const showEmpty = Boolean(teams.data && teams.data.length > 0 && rows.length === 0);

  return (
    <section className="mx-auto flex min-h-full w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.projects.header.title} description={TEXT.projects.header.description} />
        {createTeams.length > 0 ? (
          <Button type="button" variant="primary" onClick={() => setCreating(true)}>
            {TEXT.projects.create}
          </Button>
        ) : null}
      </div>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState>{TEXT.projects.createTeamFirst}</EmptyState>
        </div>
      ) : null}

      {teams.data && teams.data.length > 0 ? (
        <Field id="project-team" label={TEXT.projects.teamLabel}>
          <Combobox
            id="project-team"
            options={[
              ...(severalTeams ? [{ value: "", label: TEXT.projects.allTeams }] : []),
              ...teams.data.map((entry) => ({
                value: entry.team.id,
                label: entry.team.name,
              })),
            ]}
            value={activeTeamId}
            placeholder={severalTeams ? TEXT.projects.allTeams : TEXT.projects.selectTeam}
            searchPlaceholder={TEXT.common.search}
            emptyMessage={TEXT.common.noMatch}
            onValueChange={setTeamId}
          />
        </Field>
      ) : null}

      {showEmpty ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState>{selected ? TEXT.projects.empty : TEXT.projects.emptyAll}</EmptyState>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <Table animated={false}>
          <TableCaption>
            {selected ? TEXT.projects.tableCaption(selected.team.name) : TEXT.projects.tableCaptionAll}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.projects.columns.name}</TableHead>
              {severalTeams && !selected ? <TableHead scope="col">{TEXT.projects.columns.team}</TableHead> : null}
              <TableHead scope="col">{TEXT.projects.columns.slug}</TableHead>
              <TableHead scope="col">{TEXT.projects.columns.environment}</TableHead>
              <TableHead scope="col">{TEXT.projects.columns.models}</TableHead>
              <TableHead scope="col">{TEXT.projects.columns.open}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {rows.map(({ team, project }) => (
              <TableRow key={project.id}>
                <TableCell className="font-medium">
                  <Link
                    className="underline-offset-4 hover:underline"
                    to={`/projects/${project.id}`}
                  >
                    {project.name}
                  </Link>
                </TableCell>
                {severalTeams && !selected ? (
                  <TableCell>
                    <Link className="underline-offset-4 hover:underline" to={`/teams/${team.id}`}>
                      {team.name}
                    </Link>
                  </TableCell>
                ) : null}
                <TableCell>{project.slug}</TableCell>
                <TableCell>{environmentLabel(project.environment)}</TableCell>
                <TableCell>
                  {routes.data ? (modelCounts.get(project.id) ?? 0) : TEXT.common.dash}
                </TableCell>
                <TableCell>
                  <Button asChild variant="outline" size="sm">
                    <Link to={`/projects/${project.id}`}>{TEXT.projects.open}</Link>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      <ProjectCreateDialog
        open={creating}
        teams={createTeams}
        teamId={activeTeamId}
        onOpenChange={setCreating}
      />
    </section>
  );
}
