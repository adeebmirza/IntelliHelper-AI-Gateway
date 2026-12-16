import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { useAsync } from "../useAsync";

export function TeamsPage() {
  const { me, orgId } = useSession();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [memberTeamId, setMemberTeamId] = useState("");

  const teams = useAsync(() => (orgId ? api.teams(orgId) : Promise.resolve([])), [orgId]);
  const members = useAsync(
    () => (memberTeamId ? api.teamMembers(memberTeamId) : Promise.resolve([])),
    [memberTeamId],
  );

  const canCreate = Boolean(me && orgId && allowsAnyTeam(me, "team.create", orgId));
  const canSeeMembers = Boolean(me && orgId && allowsAnyTeam(me, "membership.manage", orgId));

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.createTeam(orgId, name, slug);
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
      <h2>Teams</h2>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>Projects live inside a team. Create the first team to get started.</EmptyState>
      ) : null}
      {teams.data && teams.data.length > 0 ? (
        <table>
          <caption>Teams in this organization</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Slug</th>
            </tr>
          </thead>
          <tbody>
            {teams.data.map((team) => (
              <tr key={team.id}>
                <td>{team.name}</td>
                <td>{team.slug}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {canCreate ? (
        <form onSubmit={(event) => void create(event)}>
          <h3>Create a team</h3>
          <Field id="team-name" label="Name">
            <input
              id="team-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </Field>
          <Field id="team-slug" label="Slug" hint="Lowercase letters, digits, and single hyphens.">
            <input
              id="team-slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              required
            />
          </Field>
          {error ? (
            <p className="state error" role="alert">
              {error}
            </p>
          ) : null}
          <button type="submit" disabled={submitting}>
            Create team
          </button>
        </form>
      ) : null}

      {canSeeMembers ? (
        <section>
          <h3>Team members</h3>
          <Field id="member-team" label="Team">
            <select
              id="member-team"
              value={memberTeamId}
              onChange={(event) => setMemberTeamId(event.target.value)}
            >
              <option value="">Select a team</option>
              {(teams.data ?? []).map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </Field>
          {memberTeamId ? (
            <>
              {members.loading ? <Loading rows={2} /> : null}
              {members.error ? (
                <ErrorBanner message={members.error} onRetry={members.reload} />
              ) : null}
              {members.data && members.data.length === 0 ? (
                <EmptyState>No members yet.</EmptyState>
              ) : null}
              {members.data && members.data.length > 0 ? (
                <table>
                  <caption>Members of the selected team</caption>
                  <thead>
                    <tr>
                      <th scope="col">Email</th>
                      <th scope="col">Role</th>
                    </tr>
                  </thead>
                  <tbody>
                    {members.data.map((member) => (
                      <tr key={member.user_id}>
                        <td>{member.email}</td>
                        <td>{member.role}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
