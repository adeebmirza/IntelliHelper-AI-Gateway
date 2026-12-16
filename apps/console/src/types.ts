export type Capability =
  | "text.chat"
  | "text.completions"
  | "text.embeddings"
  | "text.count_tokens"
  | "image.generate"
  | "image.edit"
  | "video.generate"
  | "vision.ocr"
  | "audio.transcribe"
  | "audio.speech";

export const CAPABILITIES: Capability[] = [
  "text.chat",
  "text.completions",
  "text.embeddings",
  "text.count_tokens",
  "image.generate",
  "image.edit",
  "video.generate",
  "vision.ocr",
  "audio.transcribe",
  "audio.speech",
];

export type ProviderName = "openai" | "anthropic" | "openai_compatible" | "anthropic_compatible";

export const PROVIDERS: ProviderName[] = [
  "openai",
  "anthropic",
  "openai_compatible",
  "anthropic_compatible",
];

export type Environment = "production" | "development";
export type TeamRole = "team_admin" | "developer" | "viewer";
export type ScopeType = "org" | "team" | "project" | "key";
export type Period = "day" | "month";
export type Strategy = "priority" | "weighted";

export interface OrgMembership {
  org_id: string;
  role: string;
}

export interface TeamMembership {
  team_id: string;
  role: string;
}

export interface Me {
  id: string;
  email: string;
  name: string;
  must_change_password: boolean;
  org_memberships: OrgMembership[];
  team_memberships: TeamMembership[];
}

export interface Org {
  id: string;
  name: string;
  slug: string;
  request_body_retention: string;
}

export interface Team {
  id: string;
  name: string;
  slug: string;
}

export interface Member {
  user_id: string;
  email: string;
  role: string;
}

export interface Project {
  id: string;
  org_id: string;
  team_id: string;
  name: string;
  slug: string;
  environment: string;
  ip_allowlist: string[];
}

export interface KeyMeta {
  id: string;
  name: string;
  prefix: string;
  expires_at: string | null;
  model_allowlist: string[] | null;
  created_at: string;
  revoked_at: string | null;
}

export interface KeyIssued {
  id: string;
  prefix: string;
  token: string;
}

export interface Credential {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  anthropic_version_default: string | null;
  created_at: string;
}

export interface Deployment {
  id: string;
  credential_id: string;
  provider_model: string;
  capability: string;
  enabled: boolean;
}

export interface RouteTarget {
  position: number;
  deployment_id: string;
  weight: number;
}

export interface Route {
  project_id: string;
  public_model: string;
  capability: string;
  strategy: string;
  max_attempts: number;
  per_try_timeout_ms: number;
  total_timeout_ms: number;
  targets: RouteTarget[];
}

export interface Budget {
  scope_type: string;
  scope_id: string;
  period: string;
  amount_micro_usd: number;
}

export interface RateLimit {
  scope_type: string;
  scope_id: string;
  rpm: number | null;
  tpm: number | null;
  max_concurrent: number | null;
}

export interface UsageRow {
  bucket_start: string;
  team_id: string;
  project_id: string;
  key_id: string;
  public_model: string;
  capability: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micro_usd: number | null;
}

export interface Usage {
  rows: UsageRow[];
  request_ids?: string[];
}
