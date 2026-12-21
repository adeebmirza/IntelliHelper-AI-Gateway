import type { Org } from "../../../types";
import type { RestTransport } from "./transport";

export function createOrgsRest({ api }: RestTransport) {
  return {
    orgs: () => api<Org[]>("/api/v1/orgs"),
  };
}
