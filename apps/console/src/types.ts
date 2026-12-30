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
  | "audio.speech"
  | "search.query";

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
  "search.query",
];

export function asCapability(value: string): Capability {
  return (CAPABILITIES as readonly string[]).includes(value) ? (value as Capability) : "text.chat";
}

export interface CheckLink {
  href: string;
  label: string;
}

export interface CheckProblem {
  code: number | null;
  status: string | null;
  summary: string;
  detail: string | null;
  links: CheckLink[];
}

export interface ModelCheckResult {
  ok: boolean;
  http_status: number;
  message: string;
  prompt: string | null;
  reply: string | null;
  image: string | null;
  error: CheckProblem | null;
}

export interface SearchCheckResult {
  ok: boolean;
  http_status: number;
  message: string;
  reply: string | null;
}

/** Capabilities whose only behavior is a 501 from the gateway. */
export const RESERVED_CAPABILITIES: Capability[] = [
  "image.generate",
  "image.edit",
  "video.generate",
  "vision.ocr",
  "audio.transcribe",
  "audio.speech",
];

export function isReserved(capability: string): boolean {
  return RESERVED_CAPABILITIES.some((value) => value === capability);
}

export type ProviderName =
  | "openai"
  | "anthropic"
  | "openai_compatible"
  | "anthropic_compatible"
  | "google_ai_studio"
  | "vertex_ai"
  | "bedrock"
  | "bedrock_mantle"
  | "meta"
  | "openrouter"
  | "search";

export const PROVIDERS: ProviderName[] = [
  "openai",
  "anthropic",
  "openai_compatible",
  "anthropic_compatible",
  "google_ai_studio",
  "vertex_ai",
  "bedrock",
  "bedrock_mantle",
  "meta",
  "openrouter",
  "search",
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
  sso_required: boolean;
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

export interface InvitationCreated {
  id: string | null;
  email: string;
  expires_at: string | null;
  token: string | null;
  user_id?: string | null;
  role?: string | null;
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
  project_ids: string[];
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
  search_engine: string | null;
  created_at: string;
}

export interface Deployment {
  id: string;
  credential_id: string;
  provider_model: string;
  capability: string;
  alias: string | null;
  enabled: boolean;
}

export interface TokenPrice {
  input_micro_usd_per_mtok: number | null;
  output_micro_usd_per_mtok: number | null;
  cache_read_micro_usd_per_mtok: number | null;
  cache_write_micro_usd_per_mtok: number | null;
}

export interface CatalogModel extends TokenPrice {
  id: string;
  label: string;
  capability: string;
}

export interface ModelCatalog {
  mode: "list" | "manual";
  price_source: "litellm" | "provider" | "none";
  note: string;
  models: CatalogModel[];
  prices?: Record<string, TokenPrice>;
}

export interface PriceRow extends TokenPrice {
  provider: string;
  provider_model: string;
  capability: string;
  effective_from: string;
  source: string;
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
  /** Requests in this row with no stored price. Absent on older responses. */
  unpriced_requests?: number;
  /** OpenAI-style requests, where cache reads are inside input tokens. */
  cache_in_input_requests?: number;
  /** Anthropic-style requests, where cache reads sit beside input tokens. */
  cache_beside_requests?: number;
}

export interface Usage {
  rows: UsageRow[];
  request_ids?: string[];
}

export interface AuditEvent {
  id: string;
  actor_user_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: Record<string, unknown>;
  ip: string | null;
  created_at: string;
}

export interface AuditPage {
  events: AuditEvent[];
  next_before: string | null;
}

export interface RequestMetadata {
  request_id: string;
  created_at: string;
  team_id: string;
  project_id: string;
  key_id: string;
  protocol: string;
  route: string;
  public_model: string | null;
  status: string;
  http_status: number | null;
  latency_ms: number | null;
  ttfb_ms: number | null;
  stream: boolean;
  error_code: string | null;
  body_object_key: string | null;
}

export interface RequestMetadataPage {
  requests: RequestMetadata[];
  next_before: string | null;
}
