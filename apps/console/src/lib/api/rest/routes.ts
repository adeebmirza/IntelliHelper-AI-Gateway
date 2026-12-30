import type { Capability, Route, Strategy } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export interface PutRouteBody {
  capability: Capability;
  strategy: Strategy;
  max_attempts: number;
  per_try_timeout_ms: number;
  total_timeout_ms: number;
  targets: { position: number; deployment_id: string; weight: number }[];
}

export function createRoutesRest({ api, apiVoid }: RestTransport) {
  return {
    routes: (orgId: string) => api<Route[]>(`/api/v1/orgs/${pathId(orgId)}/routes`),

    putRoute: (projectId: string, model: string, body: PutRouteBody) =>
      api<Route>(`/api/v1/projects/${pathId(projectId)}/routes/${pathId(model)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      }),

    deleteRoute: (projectId: string, model: string) =>
      apiVoid(`/api/v1/projects/${pathId(projectId)}/routes/${pathId(model)}`, {
        method: "DELETE",
      }),
  };
}
