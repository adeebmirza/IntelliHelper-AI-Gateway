import { TEXT } from "../../constants";
import { ApiError, mapHttpError } from "./errors";
import type { ApiClientConfig, ApiRequestInit } from "./types";
import { createRest, type RestApi } from "./rest";

export interface ApiClient {
  resolveUrl: (path: string) => string;
  api: <T>(path: string, init?: ApiRequestInit) => Promise<T>;
  apiVoid: (path: string, init?: ApiRequestInit) => Promise<void>;
  rest: RestApi;
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function isAbortTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  return /signal timed out|aborted due to timeout|The operation was aborted/i.test(err.message);
}

export function createApiClient(config: ApiClientConfig = {}): ApiClient {
  const baseUrl = config.baseUrl ?? "";
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const getCsrfToken = config.getCsrfToken ?? (() => null);

  const resolveUrl = (path: string) => (path.startsWith("http") ? path : `${baseUrl}${path}`);

  async function api<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (method !== "GET" && method !== "HEAD") {
      const csrf = getCsrfToken();
      if (csrf && !headers.has("x-csrf-token")) headers.set("x-csrf-token", csrf);
    }

    let response: Response;
    try {
      response = await fetchImpl(resolveUrl(path), {
        method,
        headers,
        credentials: "same-origin",
        body: init.body,
        signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? timeoutMs),
      });
    } catch (err) {
      if (isAbortTimeout(err)) {
        throw new ApiError(504, TEXT.errors.timeout);
      }
      throw err;
    }

    if (response.status === 204 || init.parseJson === false) {
      if (!response.ok) {
        throw new ApiError(response.status, mapHttpError(response.status, await parseBody(response)));
      }
      return undefined as T;
    }

    const body = await parseBody(response);
    if (!response.ok) {
      throw new ApiError(response.status, mapHttpError(response.status, body));
    }
    return body as T;
  }

  async function apiVoid(path: string, init: ApiRequestInit = {}): Promise<void> {
    await api<void>(path, { ...init, parseJson: false });
  }

  return { resolveUrl, api, apiVoid, rest: createRest({ api, apiVoid }) };
}
