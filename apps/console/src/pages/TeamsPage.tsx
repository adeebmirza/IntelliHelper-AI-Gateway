import { useState, type SubmitEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import { TEXT } from "../constants";
import { useCreateTeamMutation, useTeamMembersQuery, useTeamsQuery } from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

import { Button } from "../ui-kit/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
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
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [memberTeamId, setMemberTeamId] = useState("");

  const teams = queryView(useTeamsQuery(orgId));
  const members = queryView(useTeamMembersQuery(memberTeamId));
  const createTeam = useCreateTeamMutation(orgId);

  const canCreate = Boolean(me && orgId && allowsAnyTeam(me, "team.create", orgId));
  const canSeeMembers = Boolean(me && orgId && allowsAnyTeam(me, "membership.manage", orgId));

  function closeForm() {
    setCreating(false);
    setError(null);
    setName("");
    setSlug("");
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setError(null);
    createTeam.mutate(
      { name, slug },
      {
        onSuccess: closeForm,
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.teams.header.title} description={TEXT.teams.header.description} />
        {canCreate ? (
          <Button type="button" variant="primary" onClick={() => setCreating(true)}>
            {TEXT.teams.create}
          </Button>
        ) : null}
      </div>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>{TEXT.teams.empty}</EmptyState>
      ) : null}
      {teams.data && teams.data.length > 0 ? (
        <Table>
          <TableCaption>{TEXT.teams.tableCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.teams.columns.name}</TableHead>
              <TableHead scope="col">{TEXT.teams.columns.slug}</TableHead>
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

      <Dialog open={creating} onOpenChange={(open) => (open ? setCreating(true) : closeForm())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.teams.dialog.title}</DialogTitle>
            <DialogDescription>{TEXT.teams.dialog.description}</DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={create}>
            <Field id="team-name" label={TEXT.teams.nameLabel}>
              <Input
                id="team-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
              />
            </Field>
            <Field id="team-slug" label={TEXT.teams.slugLabel} hint={TEXT.teams.slugHint}>
              <Input
                id="team-slug"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                required
              />
            </Field>
            {error ? <FormError>{error}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeForm}>
                {TEXT.teams.dialog.cancel}
              </Button>
              <Button type="submit" disabled={createTeam.isPending} variant="primary">
                {TEXT.teams.dialog.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {canSeeMembers ? (
        <section>
          <TypographyH3 className="text-xl">{TEXT.teams.membersTitle}</TypographyH3>
          <Field id="member-team" label={TEXT.teams.teamLabel}>
            <NativeSelect
              id="member-team"
              value={memberTeamId}
              onChange={(event) => setMemberTeamId(event.target.value)}
            >
              <option value="">{TEXT.teams.selectTeam}</option>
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
                <EmptyState>{TEXT.teams.noMembers}</EmptyState>
              ) : null}
              {members.data && members.data.length > 0 ? (
                <Table>
                  <TableCaption>{TEXT.teams.membersCaption}</TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{TEXT.teams.memberColumns.email}</TableHead>
                      <TableHead scope="col">{TEXT.teams.memberColumns.role}</TableHead>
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
