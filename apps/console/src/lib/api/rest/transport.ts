import type { ApiRequestInit } from "../types";

export interface RestTransport {
  api: <T>(path: string, init?: ApiRequestInit) => Promise<T>;
  apiVoid: (path: string, init?: ApiRequestInit) => Promise<void>;
}
