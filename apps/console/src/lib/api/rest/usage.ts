import type { Usage } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createUsageRest({ api }: RestTransport) {
  return {
    usage: (orgId: string, projectId?: string) =>
      api<Usage>(
        `/api/v1/orgs/${pathId(orgId)}/usage${projectId ? `?project_id=${pathId(projectId)}` : ""}`,
      ),
  };
}
