import { useState, type SubmitEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ProjectCreateDialog } from "../components/ProjectCreateDialog";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import {
  useCreateInvitationMutation,
  useDeleteMemberMutation,
  useDeleteTeamMutation,
  useTeamMembersQuery,
  useTeamsWithProjectsQuery,
  useUpdateMemberMutation,
  useUpdateTeamMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { TeamRole } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { CopyButton } from "../ui-kit/components/ui/copy-button";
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

function teamRoleLabel(role: string): string {
  if (role === "team_admin" || role === "developer" || role === "viewer") {
    return TEXT.teams.roles[role];
  }
  return role;
}

function environmentLabel(environment: string): string {
  return environment === "production"
    ? TEXT.projects.environmentProductionShort
    : TEXT.projects.environmentDevelopmentShort;
}

export function TeamDetailPage() {
  const { teamId = "" } = useParams();
  const navigate = useNavigate();
  const { me, orgId } = useSession();
  const catalog = queryView(useTeamsWithProjectsQuery(orgId));
  const entry = catalog.data?.find((item) => item.team.id === teamId) ?? null;
  const members = queryView(useTeamMembersQuery(entry ? teamId : ""));
  const updateTeam = useUpdateTeamMutation(orgId);
  const deleteTeam = useDeleteTeamMutation(orgId);
  const updateMember = useUpdateMemberMutation(teamId);
  const deleteMember = useDeleteMemberMutation(teamId);
  const createInvitation = useCreateInvitationMutation(orgId);

  const [draftId, setDraftId] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<TeamRole>("developer");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteAdded, setInviteAdded] = useState<string | null>(null);

  if (entry && draftId !== entry.team.id) {
    setDraftId(entry.team.id);
    setName(entry.team.name);
    setError(null);
  }

  const scope = { orgId: orgId ?? "", teamId };
  const canRename = Boolean(me && orgId && allows(me, "team.update", scope));
  const canDelete = Boolean(me && orgId && allows(me, "team.delete", scope));
  const canCreateProject = Boolean(me && orgId && allows(me, "project.create", scope));
  const canInvite = Boolean(me && orgId && allows(me, "invitation.create", scope));
  const canManageMembers = Boolean(me && orgId && allows(me, "team.member.manage", scope));
  const canSeeMembers = Boolean(me && orgId && allows(me, "team.read", scope));

  function saveName(event: SubmitEvent) {
    event.preventDefault();
    setError(null);
    updateTeam.mutate(
      { teamId, name },
      { onError: (err) => setError(errorMessage(err)) },
    );
  }

  function removeTeam() {
    if (!entry || !window.confirm(TEXT.teams.deleteConfirm(entry.team.name))) {
      return;
    }
    setError(null);
    deleteTeam.mutate(teamId, {
      onSuccess: () => navigate("/teams"),
      onError: (err) => setError(errorMessage(err)),
    });
  }

  function closeInvite() {
    setInviting(false);
    setInviteError(null);
    setInviteEmail("");
    setInviteRole("developer");
    setInviteLink(null);
    setInviteAdded(null);
  }

  function invite(event: SubmitEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setInviteError(null);
    createInvitation.mutate(
      { email: inviteEmail, teamId, teamRole: inviteRole },
      {
        onSuccess: (created) => {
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

  function changeRole(userId: string, role: TeamRole) {
    setError(null);
    updateMember.mutate(
      { userId, role },
      { onError: (err) => setError(errorMessage(err)) },
    );
  }

  function removeMember(userId: string, email: string) {
    if (!window.confirm(TEXT.teams.removeMemberConfirm(email))) {
      return;
    }
    setError(null);
    deleteMember.mutate(userId, { onError: (err) => setError(errorMessage(err)) });
  }

  if (catalog.loading) {
    return <Loading />;
  }
  if (catalog.error) {
    return <ErrorBanner message={catalog.error} onRetry={catalog.reload} />;
  }
  if (!entry) {
    return (
      <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <Button asChild variant="outline" size="sm" className="self-start">
          <Link to="/teams">{TEXT.teams.back}</Link>
        </Button>
        <EmptyState>{TEXT.teams.missing}</EmptyState>
      </section>
    );
  }

  const projects = [...entry.projects].sort((left, right) => left.name.localeCompare(right.name));

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <Button asChild variant="outline" size="sm" className="self-start">
          <Link to="/teams">{TEXT.teams.back}</Link>
        </Button>
        <PageHeader title={entry.team.name} description={TEXT.teams.detailDescription} />
      </div>

      <Card variant="outline" animated={false}>
        <CardHeader>
          <CardTitle className="text-base">{TEXT.teams.renameTitle}</CardTitle>
          <CardDescription>{TEXT.teams.renameDescription}</CardDescription>
        </CardHeader>
        <CardContent>
          {canRename ? (
            <form className="flex max-w-xl flex-col gap-4" onSubmit={saveName}>
              <Field id="team-settings-name" label={TEXT.teams.nameLabel}>
                <Input
                  id="team-settings-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field id="team-settings-slug" label={TEXT.teams.slugLabel} hint={TEXT.teams.slugHint}>
                <Input id="team-settings-slug" value={entry.team.slug} readOnly />
              </Field>
              {error ? <FormError>{error}</FormError> : null}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary" disabled={updateTeam.isPending}>
                  {TEXT.teams.renameSave}
                </Button>
                {canDelete ? (
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={deleteTeam.isPending || projects.length > 0}
                    title={projects.length > 0 ? TEXT.teams.deleteBlocked : undefined}
                    onClick={removeTeam}
                  >
                    {TEXT.teams.delete}
                  </Button>
                ) : null}
              </div>
              {canDelete && projects.length > 0 ? (
                <p className="text-sm text-muted-foreground">{TEXT.teams.deleteBlocked}</p>
              ) : null}
            </form>
          ) : (
            <dl className="grid max-w-xl gap-3 text-sm">
              <div>
                <dt className="text-muted-foreground">{TEXT.teams.nameLabel}</dt>
                <dd>{entry.team.name}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{TEXT.teams.slugLabel}</dt>
                <dd>{entry.team.slug}</dd>
              </div>
            </dl>
          )}
        </CardContent>
      </Card>

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">{TEXT.teams.projectsTitle}</h2>
            <p className="text-sm text-muted-foreground">{TEXT.teams.detailDescription}</p>
          </div>
          {canCreateProject ? (
            <Button type="button" variant="primary" onClick={() => setCreating(true)}>
              {TEXT.projects.create}
            </Button>
          ) : null}
        </div>
        {projects.length === 0 ? <EmptyState>{TEXT.teams.projectsEmpty}</EmptyState> : null}
        {projects.length > 0 ? (
          <Table animated={false}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{TEXT.projects.columns.name}</TableHead>
                <TableHead scope="col">{TEXT.projects.columns.slug}</TableHead>
                <TableHead scope="col">{TEXT.projects.columns.environment}</TableHead>
                <TableHead scope="col">{TEXT.projects.columns.open}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody animated={false}>
              {projects.map((project) => (
                <TableRow key={project.id}>
                  <TableCell className="font-medium">
                    <Link className="underline-offset-4 hover:underline" to={`/projects/${project.id}`}>
                      {project.name}
                    </Link>
                  </TableCell>
                  <TableCell>{project.slug}</TableCell>
                  <TableCell>{environmentLabel(project.environment)}</TableCell>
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
      </section>

      {canSeeMembers ? (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold">{TEXT.teams.membersTitle}</h2>
              <p className="text-sm text-muted-foreground">{TEXT.teams.membersDescription}</p>
            </div>
            {canInvite ? (
              <Button type="button" variant="outline" onClick={() => setInviting(true)}>
                {TEXT.teams.invite.open}
              </Button>
            ) : null}
          </div>
          {members.loading ? <Loading rows={2} /> : null}
          {members.error ? <ErrorBanner message={members.error} onRetry={members.reload} /> : null}
          {members.data && members.data.length === 0 ? <EmptyState>{TEXT.teams.noMembers}</EmptyState> : null}
          {members.data && members.data.length > 0 ? (
            <Table animated={false}>
              <TableCaption>{TEXT.teams.membersCaption}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{TEXT.teams.memberColumns.email}</TableHead>
                  <TableHead scope="col">{TEXT.teams.memberColumns.role}</TableHead>
                  {canManageMembers ? <TableHead scope="col">{TEXT.teams.memberColumns.action}</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody animated={false}>
                {members.data.map((member) => (
                  <TableRow key={member.user_id}>
                    <TableCell>{member.email}</TableCell>
                    <TableCell>
                      {canManageMembers &&
                      (member.role === "team_admin" || member.role === "developer" || member.role === "viewer") ? (
                        <NativeSelect
                          aria-label={`${TEXT.teams.memberColumns.role} ${member.email}`}
                          value={member.role}
                          onChange={(event) => changeRole(member.user_id, event.target.value as TeamRole)}
                        >
                          <option value="developer">{TEXT.teams.roles.developer}</option>
                          <option value="team_admin">{TEXT.teams.roles.team_admin}</option>
                          <option value="viewer">{TEXT.teams.roles.viewer}</option>
                        </NativeSelect>
                      ) : (
                        teamRoleLabel(member.role)
                      )}
                    </TableCell>
                    {canManageMembers ? (
                      <TableCell>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={deleteMember.isPending}
                          onClick={() => removeMember(member.user_id, member.email)}
                        >
                          {TEXT.teams.removeMember}
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
        </section>
      ) : null}

      <ProjectCreateDialog
        open={creating}
        teams={[{ id: entry.team.id, name: entry.team.name }]}
        teamId={entry.team.id}
        onOpenChange={setCreating}
      />

      <Dialog open={inviting} onOpenChange={(open) => { if (!open) closeInvite(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.teams.invite.title}</DialogTitle>
            <DialogDescription>{TEXT.teams.invite.description}</DialogDescription>
          </DialogHeader>
          {inviteLink ? (
            <div className="mt-4 flex flex-col gap-4">
              <Field id="team-invite-link" label={TEXT.teams.invite.linkLabel} hint={TEXT.teams.invite.linkHint}>
                <Input id="team-invite-link" readOnly value={inviteLink} />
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
              <Field id="team-invite-email" label={TEXT.teams.invite.emailLabel}>
                <Input
                  id="team-invite-email"
                  type="email"
                  autoComplete="off"
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  required
                />
              </Field>
              <Field id="team-invite-role" label={TEXT.teams.invite.roleLabel} hint={TEXT.teams.invite.roleHint}>
                <NativeSelect
                  id="team-invite-role"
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
                <Button type="submit" variant="primary" disabled={createInvitation.isPending}>
                  {TEXT.teams.invite.save}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
