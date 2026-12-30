import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { Capability, Environment, Period, ScopeType, TeamRole, UsageRow } from "../../../types";
import { rest } from "../../api/singleton";
import { loadScopeCatalog, loadTeamsWithProjects } from "../../catalog";
import { queryKeys } from "../../query-keys";
import type { PutRouteBody } from "../../api/rest/routes";

function enabledId(id: string | null | undefined): id is string {
  return Boolean(id);
}

export function useTeamsQuery(orgId: string | null) {
  return useQuery({
    queryKey: queryKeys.teams(orgId ?? ""),
    enabled: enabledId(orgId),
    queryFn: () => rest.teams(orgId as string),
  });
}

export function useTeamMembersQuery(teamId: string) {
  return useQuery({
    queryKey: queryKeys.teamMembers(teamId),
    enabled: enabledId(teamId),
    queryFn: () => rest.teamMembers(teamId),
  });
}

export function useCreateTeamMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; slug: string }) => rest.createTeam(orgId as string, body.name, body.slug),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teams(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
    },
  });
}

export function useCreateInvitationMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { email: string; teamId: string; teamRole: TeamRole }) =>
      rest.createInvitation(orgId as string, {
        email: body.email,
        org_role: "member",
        team_id: body.teamId,
        team_role: body.teamRole,
      }),
    onSuccess: async (created, body) => {
      if (created.user_id) {
        await client.invalidateQueries({ queryKey: queryKeys.teamMembers(body.teamId) });
      }
    },
  });
}

export function useTeamsWithProjectsQuery(orgId: string | null) {
  return useQuery({
    queryKey: queryKeys.teamsWithProjects(orgId ?? ""),
    enabled: enabledId(orgId),
    queryFn: () => loadTeamsWithProjects(orgId as string),
  });
}

export function useCreateProjectMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { teamId: string; name: string; slug: string; environment: Environment }) =>
      rest.createProject(body.teamId, body.name, body.slug, body.environment),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
    },
  });
}

export function useUpdateProjectMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { projectId: string; name: string; slug: string; ip_allowlist: string[] }) =>
      rest.updateProject(body.projectId, {
        name: body.name,
        slug: body.slug,
        ip_allowlist: body.ip_allowlist,
      }),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
    },
  });
}

export function useDeleteProjectMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => rest.deleteProject(projectId),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
    },
  });
}

export function useUpdateTeamMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { teamId: string; name: string }) => rest.updateTeam(body.teamId, body.name),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teams(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
    },
  });
}

export function useDeleteTeamMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (teamId: string) => rest.deleteTeam(teamId),
    onSuccess: async () => {
      if (!orgId) return;
      await client.invalidateQueries({ queryKey: queryKeys.teams(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.teamsWithProjects(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
    },
  });
}

export function useUpdateMemberMutation(teamId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { userId: string; role: TeamRole }) =>
      rest.updateMember(teamId, body.userId, body.role),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.teamMembers(teamId) });
    },
  });
}

export function useDeleteMemberMutation(teamId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => rest.deleteMember(teamId, userId),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.teamMembers(teamId) });
    },
  });
}

export function useScopeCatalogQuery(orgId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.scopeCatalog(orgId ?? ""),
    enabled: enabledId(orgId) && enabled,
    queryFn: () => loadScopeCatalog(orgId as string),
  });
}

export function useKeysQuery(projectId: string) {
  return useQuery({
    queryKey: queryKeys.keys(projectId),
    enabled: enabledId(projectId),
    queryFn: () => rest.keys(projectId),
  });
}

export function useCreateKeyMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      projectId: string;
      name: string;
      expires_at: string | null;
      model_allowlist: string[] | null;
      scope?: "all" | "projects" | "teams";
      projectIds?: string[];
      teamIds?: string[];
      environment?: "development" | "production" | null;
    }) => {
      const scope = body.scope ?? "projects";
      let projectIds = body.projectIds ?? [];
      if (scope === "projects" && projectIds.length === 0) {
        projectIds = [body.projectId];
      }
      return rest.createScopedKey(orgId as string, {
        name: body.name,
        expires_at: body.expires_at,
        model_allowlist: body.model_allowlist,
        scope,
        project_ids: projectIds,
        team_ids: body.teamIds ?? [],
        environment: body.environment ?? null,
      });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["project"] });
      if (orgId) {
        await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
      }
    },
  });
}

export function useUpdateKeyMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { keyId: string; projectId: string; model_allowlist: string[] | null }) =>
      rest.updateKey(body.keyId, { model_allowlist: body.model_allowlist }),
    onSuccess: async (_updated, body) => {
      await client.invalidateQueries({ queryKey: queryKeys.keys(body.projectId) });
      if (orgId) {
        await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
      }
    },
  });
}

export function useRevokeKeyMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { keyId: string; projectId: string }) => rest.revokeKey(body.keyId),
    onSuccess: async (_revoked, body) => {
      await client.invalidateQueries({ queryKey: queryKeys.keys(body.projectId) });
      if (orgId) {
        await client.invalidateQueries({ queryKey: queryKeys.scopeCatalog(orgId) });
      }
    },
  });
}

export function useCredentialsQuery(orgId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.credentials(orgId ?? ""),
    enabled: enabledId(orgId) && enabled,
    queryFn: () => rest.credentials(orgId as string),
  });
}

export function useProviderModelsQuery(orgId: string | null, credentialId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.providerModels(orgId ?? "", credentialId ?? ""),
    enabled: enabled && enabledId(orgId) && enabledId(credentialId),
    queryFn: () => rest.providerModels(orgId as string, credentialId as string),
  });
}

export function usePricesQuery(orgId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.prices(orgId ?? ""),
    enabled: enabled && enabledId(orgId),
    queryFn: () => rest.prices(orgId as string),
  });
}

export function useDeploymentsQuery(orgId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.deployments(orgId ?? ""),
    enabled: enabledId(orgId) && enabled,
    queryFn: () => rest.deployments(orgId as string),
  });
}

export function useCreateCredentialMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (
      body: Parameters<typeof rest.createCredential>[1],
    ) => rest.createCredential(orgId as string, body),
    onSuccess: async () => {
      if (orgId) await client.invalidateQueries({ queryKey: queryKeys.credentials(orgId) });
    },
  });
}

export function useDeleteCredentialMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { id: string; cascade: boolean }) => rest.deleteCredential(body.id, body.cascade),
    onSuccess: async () => {
      if (!orgId) {
        return;
      }
      await client.invalidateQueries({ queryKey: queryKeys.credentials(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.deployments(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
    },
  });
}

export function useCreateDeploymentMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof rest.createDeployment>[1]) =>
      rest.createDeployment(orgId as string, body),
    onSuccess: async () => {
      if (!orgId) {
        return;
      }
      await client.invalidateQueries({ queryKey: queryKeys.deployments(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.prices(orgId) });
    },
  });
}

export function useUpdateDeploymentMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      provider_model: string;
      capability: Capability;
      alias?: string;
      project_ids?: string[];
      price?: {
        input_micro_usd_per_mtok: number | null;
        output_micro_usd_per_mtok: number | null;
        cache_read_micro_usd_per_mtok: number | null;
        cache_write_micro_usd_per_mtok: number | null;
      } | null;
    }) => {
      const payload: {
        provider_model: string;
        capability: Capability;
        alias?: string;
        project_ids?: string[];
        price?: (typeof body)["price"];
      } = {
        provider_model: body.provider_model,
        capability: body.capability,
        price: body.price,
      };
      if (body.alias !== undefined) {
        payload.alias = body.alias;
      }
      if (body.project_ids !== undefined) {
        payload.project_ids = body.project_ids;
      }
      return rest.updateDeployment(body.id, payload);
    },
    onSuccess: async () => {
      if (!orgId) {
        return;
      }
      await client.invalidateQueries({ queryKey: queryKeys.deployments(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
      await client.invalidateQueries({ queryKey: queryKeys.prices(orgId) });
    },
  });
}

export function useDeleteDeploymentMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { id: string; cascade: boolean }) => rest.deleteDeployment(body.id, body.cascade),
    onSuccess: async () => {
      if (orgId) {
        await client.invalidateQueries({ queryKey: queryKeys.deployments(orgId) });
        await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
      }
    },
  });
}

export function useCheckSearchMutation(orgId: string | null) {
  return useMutation({
    mutationFn: (credentialId: string) => rest.checkSearch(orgId as string, credentialId),
  });
}

export function useCheckModelMutation(orgId: string | null) {
  return useMutation({
    mutationFn: (body: {
      credentialId: string;
      provider_model: string;
      capability: Capability;
      generate?: boolean;
    }) =>
      rest.checkModel(orgId as string, body.credentialId, {
        provider_model: body.provider_model,
        capability: body.capability,
        generate: body.generate,
      }),
  });
}

export function useSetDeploymentEnabledMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { id: string; enabled: boolean }) => rest.setDeploymentEnabled(body.id, body.enabled),
    onSuccess: async () => {
      if (orgId) await client.invalidateQueries({ queryKey: queryKeys.deployments(orgId) });
    },
  });
}

export function useRoutesQuery(orgId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.routes(orgId ?? ""),
    enabled: enabledId(orgId) && enabled,
    queryFn: () => rest.routes(orgId as string),
  });
}

export function usePutRouteMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { projectId: string; model: string; policy: PutRouteBody }) =>
      rest.putRoute(body.projectId, body.model, body.policy),
    onSuccess: async () => {
      if (orgId) await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
    },
  });
}

export function useDeleteRouteMutation(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { projectId: string; model: string }) =>
      rest.deleteRoute(body.projectId, body.model),
    onSuccess: async () => {
      if (orgId) await client.invalidateQueries({ queryKey: queryKeys.routes(orgId) });
    },
  });
}

export function useRateLimitsQuery(scopeType: ScopeType, scopeId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.rateLimits(scopeType, scopeId),
    enabled: enabled && enabledId(scopeId),
    queryFn: () => rest.rateLimits(scopeType, scopeId),
  });
}

export function useBudgetsQuery(scopeType: ScopeType, scopeId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.budgets(scopeType, scopeId),
    enabled: enabled && enabledId(scopeId),
    queryFn: () => rest.budgets(scopeType, scopeId),
  });
}

export function usePutRateLimitMutation(scopeType: ScopeType, scopeId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof rest.putRateLimit>[0]) => rest.putRateLimit(body),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.rateLimits(scopeType, scopeId) });
    },
  });
}

export function useDeleteRateLimitMutation(scopeType: ScopeType, scopeId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => rest.deleteRateLimit(scopeType, scopeId),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.rateLimits(scopeType, scopeId) });
    },
  });
}

export function usePutBudgetMutation(scopeType: ScopeType, scopeId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { period: Period; amount_micro_usd: number }) =>
      rest.putBudget({
        scope_type: scopeType,
        scope_id: scopeId,
        period: body.period,
        amount_micro_usd: body.amount_micro_usd,
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.budgets(scopeType, scopeId) });
    },
  });
}

export function useDeleteBudgetMutation(scopeType: ScopeType, scopeId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (period: Period) => rest.deleteBudget(scopeType, scopeId, period),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKeys.budgets(scopeType, scopeId) });
    },
  });
}

export function useUsageQuery(
  orgId: string | null,
  projectId: string,
  enabled = true,
  since?: string,
) {
  const windowStart =
    since ?? new Date(Date.now() - 90 * 24 * 3_600_000).toISOString();
  return useQuery({
    queryKey: queryKeys.usage(orgId ?? "", projectId, since ?? "90d"),
    enabled: enabledId(orgId) && enabled,
    queryFn: async () => {
      const pageSize = 50_000;
      const rows: UsageRow[] = [];
      let requestIds: string[] | undefined;
      let offset = 0;
      for (;;) {
        const page = await rest.usage(orgId as string, projectId || undefined, windowStart, offset, pageSize);
        requestIds ??= page.request_ids;
        rows.push(...page.rows);
        if (page.rows.length < pageSize) {
          return { rows, request_ids: requestIds };
        }
        offset += pageSize;
      }
    },
  });
}

export function useAuditQuery(orgId: string | null, action: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.audit(orgId ?? "", action),
    enabled: enabledId(orgId) && enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      rest.audit(orgId as string, {
        limit: 100,
        action: action || undefined,
        before: pageParam,
      }),
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
}

export function useRequestsQuery(orgId: string | null, projectId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.requests(orgId ?? "", projectId),
    enabled: enabledId(orgId) && enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      rest.requests(orgId as string, {
        limit: 100,
        project_id: projectId || undefined,
        before: pageParam,
      }),
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
}
