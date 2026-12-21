import type {
  AuditPage,
  Budget,
  Capability,
  Credential,
  Deployment,
  Environment,
  KeyIssued,
  KeyMeta,
  Me,
  Member,
  Org,
  Period,
  Project,
  ProviderName,
  RateLimit,
  RequestMetadataPage,
  Route,
  ScopeType,
  Strategy,
  Team,
  Usage,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

const MESSAGES: Record<string, string> = {
  unauthorized: "Your session is no longer valid. Sign in again.",
  invalid_credentials: "That email and password do not match.",
  forbidden: "You do not have permission for this action.",
  csrf: "The security token expired. Reload the page and try again.",
  "password change required": "Change your password before continuing.",
  slug: "The slug must be lowercase letters, digits, and single hyphens.",
  password: "The new password must be at least 12 characters.",
  environment: "The environment cannot be changed after a project is created.",
  ip_allowlist: "Every entry must be a CIDR block such as 203.0.113.0/24.",
  scope: "That limit scope is not valid.",
  scope_id: "That limit scope is not valid.",
  position: "Target positions must be unique.",
  capability: "The capability does not match the deployment.",
  deployment: "Pick an enabled deployment from this organization.",
  family: "Every target must use the same provider family.",
  projects_remain: "Delete the team's projects first.",
  deployments_remain: "A deployment still uses this credential.",
  routes_remain: "A route target still uses this deployment.",
  last_owner: "The last owner cannot be removed.",
  conflict: "That value is already used.",
  rate_limited: "Too many attempts. Try again in a few minutes.",
  rate_limit_unavailable: "Sign-in is unavailable right now. Try again shortly.",
  sso_required: "This organization signs in with SSO. Continue with your identity provider.",
  not_implemented: "This is not available yet.",
  not_found: "Not found.",
};

const SSRF_MESSAGES: Record<string, string> = {
  url: "The base URL is not a valid URL.",
  scheme: "The base URL must use https.",
  host: "The base URL needs a host.",
  literal: "The base URL cannot use an IP address.",
  dns: "The base URL host could not be resolved.",
  address: "The base URL resolves to an address that is not allowed.",
  userinfo: "The base URL cannot contain a username or password.",
  query: "The base URL cannot contain a query string.",
  fragment: "The base URL cannot contain a fragment.",
};

interface ValidationIssue {
  loc?: (string | number)[];
  msg?: string;
}

function describe(status: number, payload: unknown): string {
  const detail = (payload as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") {
    return MESSAGES[detail] ?? `The request failed (${status}).`;
  }
  if (detail && typeof detail === "object" && "code" in detail) {
    const code = String((detail as { code: unknown }).code);
    return SSRF_MESSAGES[code] ?? MESSAGES[code] ?? `The request failed (${status}).`;
  }
  if (Array.isArray(detail)) {
    const issues = detail as ValidationIssue[];
    const text = issues
      .map((issue) => {
        const field = issue.loc?.filter((part) => part !== "body").join(".");
        return field ? `${field}: ${issue.msg ?? "invalid"}` : (issue.msg ?? "invalid");
      })
      .join("; ");
    return text || `The request failed (${status}).`;
  }
  return `The request failed (${status}).`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "Something went wrong.";
}

function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)ih_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : "";
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (method !== "GET") {
    const csrf = csrfToken();
    if (csrf) {
      headers["x-csrf-token"] = csrf;
    }
  }
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers,
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) {
    return undefined as T;
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    throw new ApiError(response.status, describe(response.status, payload));
  }
  return payload as T;
}

const id = (value: string) => encodeURIComponent(value);

// Key and admin-key ids are standard base64 in payloads, but a path segment
// cannot carry a `/`: Starlette decodes `%2F` before routing, so the request
// would 404. Send the URL-safe, unpadded form instead. The control plane
// accepts either alphabet in a path, with or without padding.
const pathKeyId = (value: string) =>
  encodeURIComponent(value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));

export const api = {
  login: (email: string, password: string) =>
    call<{ user_id: string; must_change_password: boolean }>("POST", "/login", {
      email,
      password,
    }),
  logout: () => call<void>("POST", "/logout"),
  me: () => call<Me>("GET", "/me"),
  changePassword: (current_password: string, new_password: string) =>
    call<{ must_change_password: boolean }>("POST", "/me/password", {
      current_password,
      new_password,
    }),

  orgs: () => call<Org[]>("GET", "/orgs"),

  teams: (orgId: string) => call<Team[]>("GET", `/orgs/${id(orgId)}/teams`),
  createTeam: (orgId: string, name: string, slug: string) =>
    call<Team>("POST", `/orgs/${id(orgId)}/teams`, { name, slug }),
  teamMembers: (teamId: string) => call<Member[]>("GET", `/teams/${id(teamId)}/members`),

  projects: (teamId: string) => call<Project[]>("GET", `/teams/${id(teamId)}/projects`),
  createProject: (teamId: string, name: string, slug: string, environment: Environment) =>
    call<Project>("POST", `/teams/${id(teamId)}/projects`, { name, slug, environment }),

  keys: (projectId: string) => call<KeyMeta[]>("GET", `/projects/${id(projectId)}/keys`),
  createKey: (
    projectId: string,
    body: { name: string; expires_at: string | null; model_allowlist: string[] | null },
  ) => call<KeyIssued>("POST", `/projects/${id(projectId)}/keys`, body),
  revokeKey: (keyId: string) => call<KeyMeta>("POST", `/keys/${pathKeyId(keyId)}/revoke`),

  credentials: (orgId: string) => call<Credential[]>("GET", `/orgs/${id(orgId)}/credentials`),
  createCredential: (
    orgId: string,
    body: {
      name: string;
      provider: ProviderName;
      base_url: string;
      secret: string;
      anthropic_version_default: string | null;
    },
  ) => call<Credential>("POST", `/orgs/${id(orgId)}/credentials`, body),
  deleteCredential: (credentialId: string) =>
    call<void>("DELETE", `/credentials/${id(credentialId)}`),

  deployments: (orgId: string) => call<Deployment[]>("GET", `/orgs/${id(orgId)}/deployments`),
  createDeployment: (
    orgId: string,
    body: { credential_id: string; provider_model: string; capability: Capability },
  ) => call<Deployment>("POST", `/orgs/${id(orgId)}/deployments`, body),
  setDeploymentEnabled: (deploymentId: string, enabled: boolean) =>
    call<Deployment>("PATCH", `/deployments/${id(deploymentId)}`, { enabled }),

  routes: (orgId: string) => call<Route[]>("GET", `/orgs/${id(orgId)}/routes`),
  putRoute: (
    projectId: string,
    model: string,
    body: {
      capability: Capability;
      strategy: Strategy;
      max_attempts: number;
      per_try_timeout_ms: number;
      total_timeout_ms: number;
      targets: { position: number; deployment_id: string; weight: number }[];
    },
  ) => call<Route>("PUT", `/projects/${id(projectId)}/routes/${id(model)}`, body),

  rateLimits: (scopeType: ScopeType, scopeId: string) =>
    call<RateLimit[]>("GET", `/rate-limits?scope_type=${scopeType}&scope_id=${id(scopeId)}`),
  putRateLimit: (body: {
    scope_type: ScopeType;
    scope_id: string;
    rpm: number | null;
    tpm: number | null;
    max_concurrent: number | null;
  }) => call<RateLimit>("PUT", "/rate-limits", body),
  deleteRateLimit: (scopeType: ScopeType, scopeId: string) =>
    call<void>("DELETE", `/rate-limits?scope_type=${scopeType}&scope_id=${id(scopeId)}`),

  budgets: (scopeType: ScopeType, scopeId: string) =>
    call<Budget[]>("GET", `/budgets?scope_type=${scopeType}&scope_id=${id(scopeId)}`),
  putBudget: (body: {
    scope_type: ScopeType;
    scope_id: string;
    period: Period;
    amount_micro_usd: number;
  }) => call<Budget>("PUT", "/budgets", body),
  deleteBudget: (scopeType: ScopeType, scopeId: string, period: Period) =>
    call<void>(
      "DELETE",
      `/budgets?scope_type=${scopeType}&scope_id=${id(scopeId)}&period=${period}`,
    ),

  usage: (orgId: string, projectId?: string) =>
    call<Usage>(
      "GET",
      `/orgs/${id(orgId)}/usage${projectId ? `?project_id=${id(projectId)}` : ""}`,
    ),

  audit: (
    orgId: string,
    params: { limit?: number; action?: string; before?: string } = {},
  ) => {
    const query = new URLSearchParams();
    query.set("limit", String(params.limit ?? 100));
    if (params.action) {
      query.set("action", params.action);
    }
    if (params.before) {
      query.set("before", params.before);
    }
    return call<AuditPage>("GET", `/orgs/${id(orgId)}/audit?${query.toString()}`);
  },

  requests: (
    orgId: string,
    params: { limit?: number; project_id?: string; before?: string } = {},
  ) => {
    const query = new URLSearchParams();
    query.set("limit", String(params.limit ?? 100));
    if (params.project_id) {
      query.set("project_id", params.project_id);
    }
    if (params.before) {
      query.set("before", params.before);
    }
    return call<RequestMetadataPage>("GET", `/orgs/${id(orgId)}/requests?${query.toString()}`);
  },
};
