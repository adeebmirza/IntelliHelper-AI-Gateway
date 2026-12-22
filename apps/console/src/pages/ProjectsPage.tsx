import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import { TEXT } from "../constants";
import { useCreateProjectMutation, useTeamsWithProjectsQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Environment } from "../types";

import { Button } from "../ui-kit/components/ui/button";
import { Input } from "../ui-kit/components/ui/input";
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
import { TypographyH3 } from "../ui-kit/components/ui/typography";

export function ProjectsPage() {
  const { me, orgId } = useSession();
  const [teamId, setTeamId] = useState("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [environment, setEnvironment] = useState<Environment>("development");
  const [error, setError] = useState<string | null>(null);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const createProject = useCreateProjectMutation(teamId);
  const selected = teams.data?.find((entry) => entry.team.id === teamId) ?? null;
  const canCreate = Boolean(
    me && orgId && teamId && allows(me, "project.create", { orgId, teamId }),
  );

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!teamId) {
      return;
    }
    setError(null);
    createProject.mutate(
      { name, slug, environment },
      {
        onSuccess: () => {
          setName("");
          setSlug("");
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title={TEXT.projects.header.title}
        description={TEXT.projects.header.description}
      />
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>{TEXT.projects.createTeamFirst}</EmptyState>
      ) : null}

      {teams.data && teams.data.length > 0 ? (
        <Field id="project-team" label={TEXT.projects.teamLabel}>
          <NativeSelect id="project-team" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
            <option value="">{TEXT.projects.selectTeam}</option>
            {teams.data.map((entry) => (
              <option key={entry.team.id} value={entry.team.id}>
                {entry.team.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}

      {selected ? (
        <>
          {selected.projects.length === 0 ? (
            <EmptyState>{TEXT.projects.empty}</EmptyState>
          ) : (
            <Table>
              <TableCaption>{TEXT.projects.tableCaption(selected.team.name)}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{TEXT.projects.columns.name}</TableHead>
                  <TableHead scope="col">{TEXT.projects.columns.slug}</TableHead>
                  <TableHead scope="col">{TEXT.projects.columns.environment}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {selected.projects.map((project) => (
                  <TableRow key={project.id}>
                    <TableCell>{project.name}</TableCell>
                    <TableCell>{project.slug}</TableCell>
                    <TableCell>{project.environment}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}

          {canCreate ? (
            <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void create(event)}>
              <TypographyH3 className="text-xl">{TEXT.projects.createTitle}</TypographyH3>
              <Field id="project-name" label={TEXT.projects.nameLabel}>
                <Input
                  id="project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field
                id="project-slug"
                label={TEXT.projects.slugLabel}
                hint={TEXT.projects.slugHint}
              >
                <Input
                  id="project-slug"
                  value={slug}
                  onChange={(event) => setSlug(event.target.value)}
                  required
                />
              </Field>
              <Field
                id="project-environment"
                label={TEXT.projects.environmentLabel}
                hint={TEXT.projects.environmentHint}
              >
                <NativeSelect
                  id="project-environment"
                  value={environment}
                  onChange={(event) => setEnvironment(event.target.value as Environment)}
                >
                  <option value="development">{TEXT.projects.environmentDevelopment}</option>
                  <option value="production">{TEXT.projects.environmentProduction}</option>
                </NativeSelect>
              </Field>
              {error ? (
                <FormError>{error}</FormError>
              ) : null}
              <Button type="submit" disabled={createProject.isPending} variant="primary">
                {TEXT.projects.create}
              </Button>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
