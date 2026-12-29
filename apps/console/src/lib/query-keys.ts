/** Typed cache keys. Pages invalidate these; they do not invent string keys. */
export const queryKeys = {
  teams: (orgId: string) => ["org", orgId, "teams"] as const,
  teamMembers: (teamId: string) => ["team", teamId, "members"] as const,
  teamsWithProjects: (orgId: string) => ["org", orgId, "teams-with-projects"] as const,
  scopeCatalog: (orgId: string) => ["org", orgId, "scope-catalog"] as const,
  keys: (projectId: string) => ["project", projectId, "keys"] as const,
  credentials: (orgId: string) => ["org", orgId, "credentials"] as const,
  providerModels: (orgId: string, credentialId: string) =>
    ["org", orgId, "credentials", credentialId, "models"] as const,
  prices: (orgId: string) => ["org", orgId, "prices"] as const,
  deployments: (orgId: string) => ["org", orgId, "deployments"] as const,
  routes: (orgId: string) => ["org", orgId, "routes"] as const,
  rateLimits: (scopeType: string, scopeId: string) => ["rate-limits", scopeType, scopeId] as const,
  budgets: (scopeType: string, scopeId: string) => ["budgets", scopeType, scopeId] as const,
  usage: (orgId: string, projectId: string, since: string) =>
    ["org", orgId, "usage", projectId, since] as const,
  audit: (orgId: string, action: string) => ["org", orgId, "audit", action] as const,
  requests: (orgId: string, projectId: string) => ["org", orgId, "requests", projectId] as const,
};
