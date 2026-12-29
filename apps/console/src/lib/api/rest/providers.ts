import type {
  Capability,
  Credential,
  Deployment,
  ModelCatalog,
  PriceRow,
  ProviderName,
  TokenPrice,
} from "../../../types";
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
        gcp_project?: string | null;
        gcp_location?: string | null;
        aws_region?: string | null;
        mantle_route?: "v1" | "openai" | null;
        search_engine?: string | null;
        search_options?: Record<string, string> | null;
      },
    ) =>
      api<Credential>(`/api/v1/orgs/${pathId(orgId)}/credentials`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    deleteCredential: (credentialId: string, cascade = false) =>
      apiVoid(`/api/v1/credentials/${pathId(credentialId)}${cascade ? "?cascade=true" : ""}`, {
        method: "DELETE",
      }),

    deployments: (orgId: string) => api<Deployment[]>(`/api/v1/orgs/${pathId(orgId)}/deployments`),

    createDeployment: (
      orgId: string,
      body: {
        credential_id: string;
        provider_model: string;
        capability: Capability;
        alias?: string | null;
        project_id?: string | null;
        price?: TokenPrice | null;
      },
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

    updateDeployment: (
      deploymentId: string,
      body: {
        provider_model: string;
        capability: Capability;
        alias: string;
        project_id: string | null;
        price?: TokenPrice | null;
      },
    ) =>
      api<Deployment>(`/api/v1/deployments/${pathId(deploymentId)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),

    deleteDeployment: (deploymentId: string, cascade = false) =>
      apiVoid(`/api/v1/deployments/${pathId(deploymentId)}${cascade ? "?cascade=true" : ""}`, {
        method: "DELETE",
      }),

    checkSearch: (orgId: string, credentialId: string) =>
      api<{
        ok: boolean;
        http_status: number;
        message: string;
        reply: string | null;
      }>(`/api/v1/orgs/${pathId(orgId)}/credentials/${pathId(credentialId)}/search-check`, {
        method: "POST",
        timeoutMs: 40_000,
      }),

    checkModel: (
      orgId: string,
      credentialId: string,
      body: { provider_model: string; capability: Capability; generate?: boolean },
    ) =>
      api<{
        ok: boolean;
        http_status: number;
        message: string;
        prompt: string | null;
        reply: string | null;
        image: string | null;
        error: {
          code: number | null;
          status: string | null;
          summary: string;
          detail: string | null;
          links: { href: string; label: string }[];
        } | null;
      }>(
        `/api/v1/orgs/${pathId(orgId)}/credentials/${pathId(credentialId)}/check`,
        { method: "POST", body: JSON.stringify(body), timeoutMs: 70_000 },
      ),

    providerModels: (orgId: string, credentialId: string) =>
      api<ModelCatalog>(
        `/api/v1/orgs/${pathId(orgId)}/credentials/${pathId(credentialId)}/models`,
        { timeoutMs: 25_000 },
      ),

    prices: (orgId: string) => api<PriceRow[]>(`/api/v1/orgs/${pathId(orgId)}/prices`),
  };
}
