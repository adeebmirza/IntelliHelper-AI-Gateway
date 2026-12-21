import type { Environment, Project } from "../../../types";
import { pathId } from "../ids";
import type { RestTransport } from "./transport";

export function createProjectsRest({ api }: RestTransport) {
  return {
    projects: (teamId: string) => api<Project[]>(`/api/v1/teams/${pathId(teamId)}/projects`),

    createProject: (teamId: string, name: string, slug: string, environment: Environment) =>
      api<Project>(`/api/v1/teams/${pathId(teamId)}/projects`, {
        method: "POST",
        body: JSON.stringify({ name, slug, environment }),
      }),
  };
}
