import type { InvitationCreated, Member, Team, TeamRole } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createTeamsRest({ api }: RestTransport) {
  return {
    teams: (orgId: string) => api<Team[]>(`/api/v1/orgs/${pathId(orgId)}/teams`),

    createTeam: (orgId: string, name: string, slug: string) =>
      api<Team>(`/api/v1/orgs/${pathId(orgId)}/teams`, {
        method: "POST",
        body: JSON.stringify({ name, slug }),
      }),

    teamMembers: (teamId: string) => api<Member[]>(`/api/v1/teams/${pathId(teamId)}/members`),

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
