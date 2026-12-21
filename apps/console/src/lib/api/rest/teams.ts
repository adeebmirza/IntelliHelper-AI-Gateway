import type { Member, Team } from "../../../types";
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
  };
}
