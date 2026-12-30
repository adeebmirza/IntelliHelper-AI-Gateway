import { useState, type SubmitEvent } from "react";
import { Link } from "react-router-dom";

import { errorMessage } from "../lib/api/errors";
import { TEXT } from "../constants";
import {
  useCreateInvitationMutation,
  useCreateTeamMutation,
  useTeamMembersQuery,
  useTeamsWithProjectsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allows, allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import type { TeamRole } from "../types";

import { Button } from "../ui-kit/components/ui/button";
import { CopyButton } from "../ui-kit/components/ui/copy-button";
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
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { TypographyH3, TypographyMuted } from "../ui-kit/components/ui/typography";

function teamRoleLabel(role: string): string {
  if (role === "team_admin" || role === "developer" || role === "viewer") {
    return TEXT.teams.roles[role];
  }
  return role;
}

export function TeamsPage() {
  const { me, orgId } = useSession();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [memberTeamId, setMemberTeamId] = useState("");
  const [inviting, setInviting] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteTeamId, setInviteTeamId] = useState("");
  const [inviteRole, setInviteRole] = useState<TeamRole>("developer");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteAdded, setInviteAdded] = useState<string | null>(null);

  const catalog = queryView(useTeamsWithProjectsQuery(orgId));
  const teams = {
    ...catalog,
    data: catalog.data?.map((entry) => entry.team),
  };
  const members = queryView(useTeamMembersQuery(memberTeamId));
  const createTeam = useCreateTeamMutation(orgId);
  const createInvitation = useCreateInvitationMutation(orgId);

  const canCreate = Boolean(me && orgId && allowsAnyTeam(me, "team.create", orgId));
  const canSeeMembers = Boolean(me && orgId && allowsAnyTeam(me, "team.read", orgId));
  const invitableTeams = (teams.data ?? []).filter((team) =>
    Boolean(me && orgId && allows(me, "invitation.create", { orgId, teamId: team.id })),
  );

  function closeForm() {
    setCreating(false);
    setError(null);
    setName("");
    setSlug("");
  }

  function closeInvite() {
    setInviting(false);
    setInviteError(null);
    setInviteEmail("");
    setInviteTeamId("");
    setInviteRole("developer");
    setInviteLink(null);
    setInviteAdded(null);
  }

  function openInvite() {
    const selected = invitableTeams.some((team) => team.id === memberTeamId)
      ? memberTeamId
      : invitableTeams.length === 1
        ? invitableTeams[0]?.id ?? ""
        : "";
    setInviteError(null);
    setInviteLink(null);
    setInviteAdded(null);
    setInviteEmail("");
    setInviteRole("developer");
    setInviteTeamId(selected);
    setInviting(true);
  }

  function invite(event: SubmitEvent) {
    event.preventDefault();
    if (!orgId || !inviteTeamId) {
      return;
    }
    setInviteError(null);
    createInvitation.mutate(
      { email: inviteEmail, teamId: inviteTeamId, teamRole: inviteRole },
      {
        onSuccess: (created) => {
          setMemberTeamId(inviteTeamId);
          if (created.token && created.id) {
            const token = encodeURIComponent(created.token);
            setInviteLink(`${window.location.origin}/join/${created.id}?token=${token}`);
            return;
          }
          setInviteAdded(created.email);
        },
        onError: (err) => setInviteError(errorMessage(err)),
      },
    );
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
        <div className="flex flex-wrap gap-2">
          {invitableTeams.length > 0 ? (
            <Button type="button" variant="outline" onClick={openInvite}>
              {TEXT.teams.invite.open}
            </Button>
          ) : null}
          {canCreate ? (
            <Button type="button" variant="primary" onClick={() => setCreating(true)}>
              {TEXT.teams.create}
            </Button>
          ) : null}
        </div>
      </div>
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && teams.data?.length === 0 ? (
        <EmptyState>{TEXT.teams.empty}</EmptyState>
      ) : null}
      {teams.data && teams.data.length > 0 ? (
        <Table animated={false}>
          <TableCaption>{TEXT.teams.tableCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.teams.columns.name}</TableHead>
              <TableHead scope="col">{TEXT.teams.columns.slug}</TableHead>
              <TableHead scope="col">{TEXT.teams.columns.projects}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {catalog.data?.map((entry) => (
              <TableRow key={entry.team.id}>
                <TableCell className="font-medium">
                  <Link className="underline-offset-4 hover:underline" to={`/teams/${entry.team.id}`}>
                    {entry.team.name}
                  </Link>
                </TableCell>
                <TableCell>{entry.team.slug}</TableCell>
                <TableCell>{entry.projects.length}</TableCell>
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

      <Dialog open={inviting} onOpenChange={(open) => { if (!open) closeInvite(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.teams.invite.title}</DialogTitle>
            <DialogDescription>{TEXT.teams.invite.description}</DialogDescription>
          </DialogHeader>
          {inviteLink ? (
            <div className="mt-4 flex flex-col gap-4">
              <Field id="invite-link" label={TEXT.teams.invite.linkLabel} hint={TEXT.teams.invite.linkHint}>
                <Input id="invite-link" readOnly value={inviteLink} />
              </Field>
              <DialogFooter>
                <CopyButton value={inviteLink} label={TEXT.teams.invite.copy} variant="outline" />
                <Button type="button" variant="primary" onClick={closeInvite}>
                  {TEXT.teams.invite.done}
                </Button>
              </DialogFooter>
            </div>
          ) : inviteAdded ? (
            <div className="mt-4 flex flex-col gap-4">
              <p>{TEXT.teams.invite.added(inviteAdded)}</p>
              <DialogFooter>
                <Button type="button" variant="primary" onClick={closeInvite}>
                  {TEXT.teams.invite.done}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <form className="mt-4 flex flex-col gap-4" onSubmit={invite}>
              <Field id="invite-email" label={TEXT.teams.invite.emailLabel}>
                <Input
                  id="invite-email"
                  type="email"
                  autoComplete="off"
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  required
                />
              </Field>
              <Field id="invite-team" label={TEXT.teams.teamLabel}>
                <Combobox
                  id="invite-team"
                  options={invitableTeams.map((team) => ({
                    value: team.id,
                    label: team.name,
                  }))}
                  value={inviteTeamId}
                  placeholder={TEXT.teams.selectTeam}
                  searchPlaceholder={TEXT.common.search}
                  emptyMessage={TEXT.common.noMatch}
                  onValueChange={setInviteTeamId}
                />
              </Field>
              <Field id="invite-role" label={TEXT.teams.invite.roleLabel} hint={TEXT.teams.invite.roleHint}>
                <NativeSelect
                  id="invite-role"
                  value={inviteRole}
                  onChange={(event) => setInviteRole(event.target.value as TeamRole)}
                >
                  <option value="developer">{TEXT.teams.roles.developer}</option>
                  <option value="team_admin">{TEXT.teams.roles.team_admin}</option>
                  <option value="viewer">{TEXT.teams.roles.viewer}</option>
                </NativeSelect>
              </Field>
              {inviteError ? <FormError>{inviteError}</FormError> : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={closeInvite}>
                  {TEXT.teams.invite.cancel}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={createInvitation.isPending || !inviteTeamId}
                >
                  {TEXT.teams.invite.save}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {canSeeMembers && (teams.data?.length ?? 0) > 0 ? (
        <section className="flex flex-col gap-4">
          <div>
            <TypographyH3 className="text-xl">{TEXT.teams.membersTitle}</TypographyH3>
            <TypographyMuted>{TEXT.teams.membersDescription}</TypographyMuted>
          </div>
          <Field id="member-team" label={TEXT.teams.teamLabel}>
            <Combobox
              id="member-team"
              options={[
                { value: "", label: TEXT.teams.selectTeam },
                ...(teams.data ?? []).map((team) => ({
                  value: team.id,
                  label: team.name,
                })),
              ]}
              value={memberTeamId}
              placeholder={TEXT.teams.selectTeam}
              searchPlaceholder={TEXT.common.search}
              emptyMessage={TEXT.common.noMatch}
              onValueChange={setMemberTeamId}
            />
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
                <Table animated={false}>
                  <TableCaption>{TEXT.teams.membersCaption}</TableCaption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{TEXT.teams.memberColumns.email}</TableHead>
                      <TableHead scope="col">{TEXT.teams.memberColumns.role}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody animated={false}>
                    {members.data.map((member) => (
                      <TableRow key={member.user_id}>
                        <TableCell>{member.email}</TableCell>
                        <TableCell>{teamRoleLabel(member.role)}</TableCell>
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
