import { useState, type SubmitEvent } from "react";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { useCreateProjectMutation, useTeamsWithProjectsQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Environment } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Combobox } from "../ui-kit/components/ui/combobox";
import { Input } from "../ui-kit/components/ui/input";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";

export function ProjectsPage() {
  const { me, orgId } = useSession();
  const [teamId, setTeamId] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [environment, setEnvironment] = useState<Environment>("development");
  const [error, setError] = useState<string | null>(null);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const activeTeamId = teamId || (teams.data?.length === 1 ? (teams.data[0]?.team.id ?? "") : "");
  const createProject = useCreateProjectMutation(orgId, activeTeamId);
  const selected = teams.data?.find((entry) => entry.team.id === activeTeamId) ?? null;
  const canCreate = Boolean(
    me && orgId && activeTeamId && allows(me, "project.create", { orgId, teamId: activeTeamId }),
  );

  function closeForm() {
    setCreating(false);
    setError(null);
    setName("");
    setSlug("");
    setEnvironment("development");
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    if (!activeTeamId) {
      return;
    }
    setError(null);
    createProject.mutate(
      { name, slug, environment },
      {
        onSuccess: closeForm,
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  const showEmpty = Boolean(selected && selected.projects.length === 0);

  return (
    <section className="mx-auto flex min-h-full w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.projects.header.title} description={TEXT.projects.header.description} />
        {canCreate ? (
          <Button type="button" variant="primary" onClick={() => setCreating(true)}>
            {TEXT.projects.create}
          </Button>
        ) : null}
      </div>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {error && !creating ? <FormError>{error}</FormError> : null}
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
              ...(teams.data.length > 1 ? [{ value: "", label: TEXT.projects.selectTeam }] : []),
              ...teams.data.map((entry) => ({
                value: entry.team.id,
                label: entry.team.name,
              })),
            ]}
            value={activeTeamId}
            placeholder={TEXT.projects.selectTeam}
            searchPlaceholder={TEXT.common.search}
            emptyMessage={TEXT.common.noMatch}
            onValueChange={setTeamId}
          />
        </Field>
      ) : null}

      {showEmpty ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState>{TEXT.projects.empty}</EmptyState>
        </div>
      ) : null}

      {selected && selected.projects.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.projects.columns.name}</TableHead>
              <TableHead scope="col">{TEXT.projects.columns.slug}</TableHead>
              <TableHead scope="col">{TEXT.projects.columns.environment}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {selected.projects.map((project) => (
              <TableRow key={project.id}>
                <TableCell className="font-medium">{project.name}</TableCell>
                <TableCell>{project.slug}</TableCell>
                <TableCell>
                  {project.environment === "production"
                    ? TEXT.projects.environmentProductionShort
                    : TEXT.projects.environmentDevelopmentShort}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      <Dialog open={creating} onOpenChange={(open) => (open ? setCreating(true) : closeForm())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.projects.dialog.title}</DialogTitle>
            <DialogDescription>{TEXT.projects.dialog.description}</DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={create}>
            <Field id="project-name" label={TEXT.projects.dialog.nameLabel}>
              <Input
                id="project-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
              />
            </Field>
            <Field id="project-slug" label={TEXT.projects.dialog.slugLabel} hint={TEXT.projects.dialog.slugHint}>
              <Input
                id="project-slug"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                required
              />
            </Field>
            <Field
              id="project-environment"
              label={TEXT.projects.dialog.environmentLabel}
              hint={TEXT.projects.dialog.environmentHint}
            >
              <NativeSelect
                id="project-environment"
                value={environment}
                onChange={(event) => setEnvironment(event.target.value as Environment)}
              >
                <option value="development">{TEXT.projects.dialog.environmentDevelopment}</option>
                <option value="production">{TEXT.projects.dialog.environmentProduction}</option>
              </NativeSelect>
            </Field>
            {error ? <FormError>{error}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeForm}>
                {TEXT.projects.dialog.cancel}
              </Button>
              <Button type="submit" variant="primary" disabled={createProject.isPending}>
                {TEXT.projects.dialog.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
