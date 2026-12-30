import type { InvitationCreated, Member, Team, TeamRole } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createTeamsRest({ api, apiVoid }: RestTransport) {
  return {
    teams: (orgId: string) => api<Team[]>(`/api/v1/orgs/${pathId(orgId)}/teams`),

    createTeam: (orgId: string, name: string, slug: string) =>
      api<Team>(`/api/v1/orgs/${pathId(orgId)}/teams`, {
        method: "POST",
        body: JSON.stringify({ name, slug }),
      }),

    updateTeam: (teamId: string, name: string) =>
      api<Team>(`/api/v1/teams/${pathId(teamId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      }),

    deleteTeam: (teamId: string) => apiVoid(`/api/v1/teams/${pathId(teamId)}`, { method: "DELETE" }),

    teamMembers: (teamId: string) => api<Member[]>(`/api/v1/teams/${pathId(teamId)}/members`),

    updateMember: (teamId: string, userId: string, role: TeamRole) =>
      api<Member>(`/api/v1/teams/${pathId(teamId)}/members/${pathId(userId)}`, {
        method: "PATCH",
        body: JSON.stringify({ role }),
      }),

    deleteMember: (teamId: string, userId: string) =>
      apiVoid(`/api/v1/teams/${pathId(teamId)}/members/${pathId(userId)}`, { method: "DELETE" }),

    createInvitation: (
      orgId: string,
      body: { email: string; org_role: "member"; team_id: string; team_role: TeamRole },
    ) =>
      api<InvitationCreated>(`/api/v1/orgs/${pathId(orgId)}/invitations`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    acceptInvitation: (invitationId: string, body: { token: string; name: string; password: string }) =>
      api<{ user_id: string }>(`/api/v1/invitations/${pathId(invitationId)}/accept`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
  };
}
