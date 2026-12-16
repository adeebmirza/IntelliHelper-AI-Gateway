import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { ShowOnceModal } from "../components/ShowOnceModal";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadTeamsWithProjects } from "../data";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Project } from "../types";
import { useAsync } from "../useAsync";

interface ProjectOption {
  project: Project;
  label: string;
}

export function KeysPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [allowlist, setAllowlist] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);

  const teams = useAsync(
    () => (orgId ? loadTeamsWithProjects(orgId) : Promise.resolve([])),
    [orgId],
  );
  const options: ProjectOption[] = (teams.data ?? []).flatMap((entry) =>
    entry.projects.map((project) => ({
      project,
      label: `${entry.team.name} / ${project.name}`,
    })),
  );
  const selected = options.find((option) => option.project.id === projectId) ?? null;

  const keys = useAsync(
    () => (projectId ? api.keys(projectId) : Promise.resolve([])),
    [projectId],
  );

  const canCreate = Boolean(
    me &&
      orgId &&
      selected &&
      allows(me, "key.create", {
        orgId,
        teamId: selected.project.team_id,
        environment: selected.project.environment,
      }) &&
      (selected.project.environment !== "production" ||
        allows(me, "key.create_production", {
          orgId,
          teamId: selected.project.team_id,
          environment: selected.project.environment,
        })),
  );

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!projectId) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const models = allowlist
        .split(",")
        .map((model) => model.trim())
        .filter((model) => model.length > 0);
      const created = await api.createKey(projectId, {
        name,
        expires_at: expiresOn ? new Date(`${expiresOn}T00:00:00Z`).toISOString() : null,
        model_allowlist: models.length > 0 ? models : null,
      });
      setName("");
      setExpiresOn("");
      setAllowlist("");
      setIssued(created.token);
      keys.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function revoke(keyId: string) {
    setError(null);
    try {
      await api.revokeKey(keyId);
      keys.reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section>
      <h2>API keys</h2>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && options.length === 0 ? (
        <EmptyState>Create a project to issue a key.</EmptyState>
      ) : null}

      {options.length > 0 ? (
        <Field id="key-project" label="Project">
          <select
            id="key-project"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">Select a project</option>
            {options.map((option) => (
              <option key={option.project.id} value={option.project.id}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
      ) : null}

      {projectId ? (
        <>
          {keys.loading ? <Loading rows={2} /> : null}
          {keys.error ? <ErrorBanner message={keys.error} onRetry={keys.reload} /> : null}
          {!keys.loading && !keys.error && keys.data?.length === 0 ? (
            <EmptyState>No keys.</EmptyState>
          ) : null}
          {keys.data && keys.data.length > 0 ? (
            <table>
              <caption>Keys in this project</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Prefix</th>
                  <th scope="col">Created</th>
                  <th scope="col">Status</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {keys.data.map((key) => (
                  <tr key={key.id}>
                    <td>{key.name}</td>
                    <td>{key.prefix}</td>
                    <td>{key.created_at}</td>
                    <td>{key.revoked_at ? `revoked ${key.revoked_at}` : "active"}</td>
                    <td>
                      {key.revoked_at ? null : (
                        <button type="button" onClick={() => void revoke(key.id)}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}

          {canCreate ? (
            <form onSubmit={(event) => void create(event)}>
              <h3>Issue a key</h3>
              <Field id="key-name" label="Name">
                <input
                  id="key-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field id="key-expires" label="Expires on" hint="Optional. UTC date.">
                <input
                  id="key-expires"
                  type="date"
                  value={expiresOn}
                  onChange={(event) => setExpiresOn(event.target.value)}
                />
              </Field>
              <Field
                id="key-allowlist"
                label="Model allowlist"
                hint="Optional. Comma-separated model names."
              >
                <input
                  id="key-allowlist"
                  value={allowlist}
                  onChange={(event) => setAllowlist(event.target.value)}
                />
              </Field>
              {error ? (
                <p className="state error" role="alert">
                  {error}
                </p>
              ) : null}
              <button type="submit" disabled={submitting}>
                Issue key
              </button>
            </form>
          ) : null}
        </>
      ) : null}

      {issued ? <ShowOnceModal token={issued} onClose={() => setIssued(null)} /> : null}
    </section>
  );
}
