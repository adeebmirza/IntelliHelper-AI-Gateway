import type { ApiClient } from "./client";
import type { RestApi } from "./rest";

let current: ApiClient | null = null;

export function configureApi(client: ApiClient): ApiClient {
  current = client;
  return client;
}

export function getApi(): ApiClient {
  if (!current) {
    throw new Error("API client is not configured. Call configureApi(createApiClient(...)) at app startup.");
  }
  return current;
}

export const rest: RestApi = new Proxy({} as RestApi, {
  get(_target, prop) {
    const value = getApi().rest[prop as keyof RestApi];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(getApi().rest) : value;
  },
});
