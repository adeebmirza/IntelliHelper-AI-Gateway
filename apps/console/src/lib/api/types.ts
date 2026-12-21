export interface ApiRequestInit {
  method?: string;
  body?: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** When false, a successful response is not parsed as JSON. */
  parseJson?: boolean;
}

export interface ApiClientConfig {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  getCsrfToken?: () => string | null;
}
