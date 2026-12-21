import type { Budget, Period, RateLimit, ScopeType } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createLimitsRest({ api, apiVoid }: RestTransport) {
  return {
    rateLimits: (scopeType: ScopeType, scopeId: string) =>
      api<RateLimit[]>(`/api/v1/rate-limits?scope_type=${scopeType}&scope_id=${pathId(scopeId)}`),

    putRateLimit: (body: {
      scope_type: ScopeType;
      scope_id: string;
      rpm: number | null;
      tpm: number | null;
      max_concurrent: number | null;
    }) => api<RateLimit>("/api/v1/rate-limits", { method: "PUT", body: JSON.stringify(body) }),

    deleteRateLimit: (scopeType: ScopeType, scopeId: string) =>
      apiVoid(`/api/v1/rate-limits?scope_type=${scopeType}&scope_id=${pathId(scopeId)}`, {
        method: "DELETE",
      }),

    budgets: (scopeType: ScopeType, scopeId: string) =>
      api<Budget[]>(`/api/v1/budgets?scope_type=${scopeType}&scope_id=${pathId(scopeId)}`),

    putBudget: (body: {
      scope_type: ScopeType;
      scope_id: string;
      period: Period;
      amount_micro_usd: number;
    }) => api<Budget>("/api/v1/budgets", { method: "PUT", body: JSON.stringify(body) }),

    deleteBudget: (scopeType: ScopeType, scopeId: string, period: Period) =>
      apiVoid(
        `/api/v1/budgets?scope_type=${scopeType}&scope_id=${pathId(scopeId)}&period=${period}`,
        { method: "DELETE" },
      ),
  };
}
