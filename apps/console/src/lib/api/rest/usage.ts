import type { Usage } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createUsageRest({ api }: RestTransport) {
  return {
    usage: (orgId: string, projectId?: string, since?: string) => {
      const params = new URLSearchParams();
      if (projectId) params.set("project_id", projectId);
      if (since) params.set("since", since);
      const query = params.toString();
      return api<Usage>(`/api/v1/orgs/${pathId(orgId)}/usage${query ? `?${query}` : ""}`);
    },
  };
}
