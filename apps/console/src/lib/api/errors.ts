export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(detail);
    this.name = "ApiError";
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
  deployments_remain: "This provider still has models, so it was not deleted.",
  routes_remain: "A route still uses this model, so it was not deleted.",
  empty: "Nothing to change.",
  revoked: "This key is revoked.",
  alias: "Use a name without slashes. Spaces are fine.",
  alias_taken: "That name is already used by another model.",
  alias_linked: "This model has its own name, so it cannot share a route with another model.",
  project: "Choose the project that should answer this name.",
  last_owner: "The last owner cannot be removed.",
  conflict: "That value is already used.",
  rate_limited: "Too many attempts. Try again in a few minutes.",
  rate_limit_unavailable: "Sign-in is unavailable right now. Try again shortly.",
  sso_required: "This organization signs in with SSO. Continue with your identity provider.",
  not_implemented: "This is not available yet.",
  not_found: "Not found.",
  gcp_project: "Enter a Google Cloud project id, such as my-vertex-project.",
  gcp_location: "Enter a Vertex location, such as global or us-central1.",
  aws_region: "Enter an AWS region, such as us-east-1.",
  mantle_route: "Choose the Bedrock Mantle path prefix.",
  studio_key: "Paste a Gemini API key from Google AI Studio. A service-account file is not that key.",
  vertex_key: "Paste a Google access token, or a service-account JSON key.",
  vertex_account:
    "That service-account key must include a client email and a PKCS#8 private key, and it must use Google's token endpoint.",
  bedrock_key:
    "Paste an Amazon Bedrock API key. An IAM access key id is not accepted; Bedrock is called with a bearer token.",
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

export function mapHttpError(status: number, payload: unknown): string {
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
