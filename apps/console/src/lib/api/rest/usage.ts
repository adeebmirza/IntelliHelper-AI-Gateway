import type { Usage } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createUsageRest({ api }: RestTransport) {
  return {
    usage: (orgId: string, projectId?: string, since?: string, offset = 0, limit = 50_000) => {
      const params = new URLSearchParams();
      if (projectId) params.set("project_id", projectId);
      if (since) params.set("since", since);
      if (offset > 0) params.set("offset", String(offset));
      if (limit !== 10_000) params.set("limit", String(limit));
      const query = params.toString();
      return api<Usage>(`/api/v1/orgs/${pathId(orgId)}/usage${query ? `?${query}` : ""}`);
    },
  };
}
