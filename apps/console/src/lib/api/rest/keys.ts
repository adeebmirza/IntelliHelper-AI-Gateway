import type { KeyIssued, KeyMeta } from "../../../types";
import { pathId, pathKeyId } from "../ids";
import type { RestTransport } from "./transport";

export function createKeysRest({ api }: RestTransport) {
  return {
    keys: (projectId: string) => api<KeyMeta[]>(`/api/v1/projects/${pathId(projectId)}/keys`),

    createKey: (
      projectId: string,
      body: { name: string; expires_at: string | null; model_allowlist: string[] | null },
    ) =>
      api<KeyIssued>(`/api/v1/projects/${pathId(projectId)}/keys`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    createScopedKey: (
      orgId: string,
      body: {
        name: string;
        expires_at: string | null;
        model_allowlist: string[] | null;
        scope: "all" | "projects" | "teams";
        project_ids: string[];
        team_ids: string[];
        environment: "development" | "production" | null;
      },
    ) =>
      api<KeyIssued>(`/api/v1/orgs/${pathId(orgId)}/keys`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    updateKey: (keyId: string, body: { model_allowlist: string[] | null }) =>
      api<KeyMeta>(`/api/v1/keys/${pathKeyId(keyId)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),

    revokeKey: (keyId: string) =>
      api<KeyMeta>(`/api/v1/keys/${pathKeyId(keyId)}/revoke`, { method: "POST" }),
  };
}
