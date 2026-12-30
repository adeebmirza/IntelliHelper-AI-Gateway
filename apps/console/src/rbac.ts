import type { Me } from "./types";

type Cell = "yes" | "no" | "team" | "dev";

// Columns: owner, org admin, billing, team_admin, developer, viewer.
const MATRIX: Record<string, Cell[]> = {
  "org.read": ["yes", "yes", "yes", "yes", "yes", "yes"],
  "org.update": ["yes", "yes", "no", "no", "no", "no"],
  "org.delete": ["yes", "no", "no", "no", "no", "no"],
  "team.create": ["yes", "yes", "no", "no", "no", "no"],
  "team.read": ["yes", "yes", "no", "team", "team", "team"],
  "team.update": ["yes", "yes", "no", "team", "no", "no"],
  "team.delete": ["yes", "yes", "no", "no", "no", "no"],
  "team.member.manage": ["yes", "yes", "no", "team", "no", "no"],
  "project.create": ["yes", "yes", "no", "team", "no", "no"],
  "project.read": ["yes", "yes", "no", "team", "team", "team"],
  "project.update": ["yes", "yes", "no", "team", "no", "no"],
  "project.delete": ["yes", "yes", "no", "team", "no", "no"],
  "key.create": ["yes", "yes", "no", "team", "dev", "no"],
  "key.create_production": ["yes", "yes", "no", "team", "no", "no"],
  "key.read": ["yes", "yes", "no", "team", "team", "team"],
  "key.revoke": ["yes", "yes", "no", "team", "dev", "no"],
  "credential.create": ["yes", "yes", "no", "no", "no", "no"],
  "credential.read": ["yes", "yes", "no", "team", "no", "no"],
  "credential.delete": ["yes", "yes", "no", "no", "no", "no"],
  "deployment.read": ["yes", "yes", "no", "team", "team", "no"],
  "deployment.write": ["yes", "yes", "no", "no", "no", "no"],
  "policy.read": ["yes", "yes", "no", "team", "team", "team"],
  "policy.write": ["yes", "yes", "no", "team", "dev", "no"],
  "policy.write_production": ["yes", "yes", "no", "team", "no", "no"],
  "budget.read": ["yes", "yes", "yes", "team", "no", "team"],
  "budget.write": ["yes", "yes", "yes", "team", "no", "no"],
  "rate_limit.read": ["yes", "yes", "yes", "team", "team", "team"],
  "rate_limit.write": ["yes", "yes", "no", "team", "no", "no"],
  "price.read": ["yes", "yes", "yes", "team", "no", "no"],
  "price.write": ["yes", "yes", "no", "no", "no", "no"],
  "usage.read": ["yes", "yes", "no", "team", "team", "team"],
  "usage.read_cost_only": ["yes", "yes", "yes", "team", "team", "team"],
  "request.read": ["yes", "yes", "no", "team", "team", "team"],
  "audit.read": ["yes", "yes", "no", "team", "no", "team"],
  "membership.manage": ["yes", "yes", "no", "no", "no", "no"],
  "invitation.create": ["yes", "yes", "no", "team", "no", "no"],
  "admin_key.create": ["yes", "yes", "no", "no", "no", "no"],
  "admin_key.revoke": ["yes", "yes", "no", "no", "no", "no"],
};

const ORG_COLUMN: Record<string, number> = { owner: 0, admin: 1, billing: 2 };
const TEAM_COLUMN: Record<string, number> = { team_admin: 3, developer: 4, viewer: 5 };

export interface Scope {
  orgId: string;
  teamId?: string | null;
  environment?: string | null;
}

function matches(cell: Cell, teamOk: boolean, environment: string | null | undefined): boolean {
  if (cell === "yes") {
    return true;
  }
  if (cell === "team") {
    return teamOk;
  }
  if (cell === "dev") {
    return teamOk && environment === "development";
  }
  return false;
}

export function allows(me: Me, permission: string, scope: Scope): boolean {
  const row = MATRIX[permission];
  if (!row) {
    return false;
  }
  const orgRole = me.org_memberships.find((entry) => entry.org_id === scope.orgId)?.role;
  if (!orgRole) {
    return false;
  }
  const orgColumn = ORG_COLUMN[orgRole];
  if (orgColumn !== undefined) {
    const teamOk = orgRole === "owner" || orgRole === "admin";
    const orgCell = row[orgColumn];
    if (orgCell && matches(orgCell, teamOk, scope.environment)) {
      return true;
    }
  }
  if (permission === "org.read") {
    return true;
  }
  if (!scope.teamId) {
    return false;
  }
  const teamRole = me.team_memberships.find((entry) => entry.team_id === scope.teamId)?.role;
  const teamColumn = teamRole ? TEAM_COLUMN[teamRole] : undefined;
  if (teamColumn === undefined) {
    return false;
  }
  const teamCell = row[teamColumn];
  return teamCell ? matches(teamCell, true, scope.environment) : false;
}

export function canWritePolicy(
  me: Me,
  orgId: string,
  teamId: string,
  environment: string,
): boolean {
  const scope = { orgId, teamId, environment };
  return (
    allows(me, "policy.write", scope) &&
    (environment !== "production" || allows(me, "policy.write_production", scope))
  );
}

export function canReadUsage(me: Me, orgId: string): boolean {
  return allowsAnyTeam(me, "usage.read", orgId) || allowsAnyTeam(me, "usage.read_cost_only", orgId);
}

export function allowsAnyTeam(me: Me, permission: string, orgId: string): boolean {
  if (allows(me, permission, { orgId })) {
    return true;
  }
  return me.team_memberships.some((entry) =>
    allows(me, permission, { orgId, teamId: entry.team_id }),
  );
}
