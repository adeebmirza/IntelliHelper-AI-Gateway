import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadTeamsWithProjects } from "../data";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Environment } from "../types";
import { useAsync } from "../useAsync";

export function ProjectsPage() {
  const { me, orgId } = useSession();
  const [teamId, setTeamId] = useState("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [environment, setEnvironment] = useState<Environment>("development");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const teams = useAsync(
    () => (orgId ? loadTeamsWithProjects(orgId) : Promise.resolve([])),
    [orgId],
  );
  const selected = teams.data?.find((entry) => entry.team.id === teamId) ?? null;
  const canCreate = Boolean(
    me && orgId && teamId && allows(me, "project.create", { orgId, teamId }),
  );

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!teamId) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.createProject(teamId, name, slug, environment);
      setName("");
      setSlug("");
      teams.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section>
      <h2>Projects</h2>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>Create a team first. Projects live inside a team.</EmptyState>
      ) : null}

      {teams.data && teams.data.length > 0 ? (
        <Field id="project-team" label="Team">
          <select id="project-team" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
            <option value="">Select a team</option>
            {teams.data.map((entry) => (
              <option key={entry.team.id} value={entry.team.id}>
                {entry.team.name}
              </option>
            ))}
          </select>
        </Field>
      ) : null}

      {selected ? (
        <>
          {selected.projects.length === 0 ? (
            <EmptyState>Create a project to issue a key.</EmptyState>
          ) : (
            <table>
              <caption>Projects in {selected.team.name}</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Slug</th>
                  <th scope="col">Environment</th>
                </tr>
              </thead>
              <tbody>
                {selected.projects.map((project) => (
                  <tr key={project.id}>
                    <td>{project.name}</td>
                    <td>{project.slug}</td>
                    <td>{project.environment}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {canCreate ? (
            <form onSubmit={(event) => void create(event)}>
              <h3>Create a project</h3>
              <Field id="project-name" label="Name">
                <input
                  id="project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field
                id="project-slug"
                label="Slug"
                hint="Lowercase letters, digits, and single hyphens."
              >
                <input
                  id="project-slug"
                  value={slug}
                  onChange={(event) => setSlug(event.target.value)}
                  required
                />
              </Field>
              <Field
                id="project-environment"
                label="Environment"
                hint="The environment cannot be changed after the project is created."
              >
                <select
                  id="project-environment"
                  value={environment}
                  onChange={(event) => setEnvironment(event.target.value as Environment)}
                >
                  <option value="development">development</option>
                  <option value="production">production</option>
                </select>
              </Field>
              {error ? (
                <p className="state error" role="alert">
                  {error}
                </p>
              ) : null}
              <button type="submit" disabled={submitting}>
                Create project
              </button>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
