import type { AuditPage, RequestMetadataPage } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

const PAGE_SIZE = 100;

export function createObserveRest({ api }: RestTransport) {
  return {
    audit: (
      orgId: string,
      params: { limit?: number; action?: string; before?: string } = {},
    ) => {
      const query = new URLSearchParams();
      query.set("limit", String(params.limit ?? PAGE_SIZE));
      if (params.action) query.set("action", params.action);
      if (params.before) query.set("before", params.before);
      return api<AuditPage>(`/api/v1/orgs/${pathId(orgId)}/audit?${query.toString()}`);
    },

    requests: (
      orgId: string,
      params: { limit?: number; project_id?: string; before?: string } = {},
    ) => {
      const query = new URLSearchParams();
      query.set("limit", String(params.limit ?? PAGE_SIZE));
      if (params.project_id) query.set("project_id", params.project_id);
      if (params.before) query.set("before", params.before);
      return api<RequestMetadataPage>(`/api/v1/orgs/${pathId(orgId)}/requests?${query.toString()}`);
    },
  };
}
