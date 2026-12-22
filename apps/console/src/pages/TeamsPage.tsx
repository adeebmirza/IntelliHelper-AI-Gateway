import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import { useCreateTeamMutation, useTeamMembersQuery, useTeamsQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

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

export function TeamsPage() {
  const { me, orgId } = useSession();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [memberTeamId, setMemberTeamId] = useState("");

  const teams = queryView(useTeamsQuery(orgId));
  const members = queryView(useTeamMembersQuery(memberTeamId));
  const createTeam = useCreateTeamMutation(orgId);

  const canCreate = Boolean(me && orgId && allowsAnyTeam(me, "team.create", orgId));
  const canSeeMembers = Boolean(me && orgId && allowsAnyTeam(me, "membership.manage", orgId));

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setError(null);
    createTeam.mutate(
      { name, slug },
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
        title="Teams"
        description="A team owns projects. Put people who share the same apps in one team, then create a project for each app."
      />
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>Projects live inside a team. Create the first team to get started.</EmptyState>
      ) : null}
      {teams.data && teams.data.length > 0 ? (
        <Table>
          <TableCaption>Teams in this organization</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Slug</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {teams.data.map((team) => (
              <TableRow key={team.id}>
                <TableCell>{team.name}</TableCell>
                <TableCell>{team.slug}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      {canCreate ? (
        <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void create(event)}>
          <TypographyH3 className="text-xl">Create a team</TypographyH3>
          <Field id="team-name" label="Name">
            <Input
              id="team-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </Field>
          <Field id="team-slug" label="Slug" hint="Lowercase letters, digits, and single hyphens.">
            <Input
              id="team-slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              required
            />
          </Field>
          {error ? (
            <FormError>{error}</FormError>
          ) : null}
          <Button type="submit" disabled={createTeam.isPending} variant="primary">
            Create team
          </Button>
        </form>
      ) : null}

      {canSeeMembers ? (
        <section>
          <TypographyH3 className="text-xl">Team members</TypographyH3>
          <Field id="member-team" label="Team">
            <NativeSelect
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
            </NativeSelect>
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
                <Table>
                  <TableCaption>Members of the selected team</TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Email</TableHead>
                      <TableHead scope="col">Role</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {members.data.map((member) => (
                      <TableRow key={member.user_id}>
                        <TableCell>{member.email}</TableCell>
                        <TableCell>{member.role}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
