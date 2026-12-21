import { createAuthRest } from "./auth";
import { createKeysRest } from "./keys";
import { createLimitsRest } from "./limits";
import { createObserveRest } from "./observe";
import { createOrgsRest } from "./orgs";
import { createProjectsRest } from "./projects";
import { createProvidersRest } from "./providers";
import { createRoutesRest } from "./routes";
import { createTeamsRest } from "./teams";
import type { RestTransport } from "./transport";
import { createUsageRest } from "./usage";

export type { RestTransport } from "./transport";

export function createRest(transport: RestTransport) {
  return {
    ...createAuthRest(transport),
    ...createOrgsRest(transport),
    ...createTeamsRest(transport),
    ...createProjectsRest(transport),
    ...createKeysRest(transport),
    ...createProvidersRest(transport),
    ...createRoutesRest(transport),
    ...createLimitsRest(transport),
    ...createUsageRest(transport),
    ...createObserveRest(transport),
  };
}

export type RestApi = ReturnType<typeof createRest>;
