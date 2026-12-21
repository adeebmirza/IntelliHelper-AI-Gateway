import type { Capability, Credential, Deployment, ProviderName } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createProvidersRest({ api, apiVoid }: RestTransport) {
  return {
    credentials: (orgId: string) => api<Credential[]>(`/api/v1/orgs/${pathId(orgId)}/credentials`),

    createCredential: (
      orgId: string,
      body: {
        name: string;
        provider: ProviderName;
        base_url: string;
        secret: string;
        anthropic_version_default: string | null;
      },
    ) =>
      api<Credential>(`/api/v1/orgs/${pathId(orgId)}/credentials`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    deleteCredential: (credentialId: string) =>
      apiVoid(`/api/v1/credentials/${pathId(credentialId)}`, { method: "DELETE" }),

    deployments: (orgId: string) => api<Deployment[]>(`/api/v1/orgs/${pathId(orgId)}/deployments`),

    createDeployment: (
      orgId: string,
      body: { credential_id: string; provider_model: string; capability: Capability },
    ) =>
      api<Deployment>(`/api/v1/orgs/${pathId(orgId)}/deployments`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    setDeploymentEnabled: (deploymentId: string, enabled: boolean) =>
      api<Deployment>(`/api/v1/deployments/${pathId(deploymentId)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      }),
  };
}
