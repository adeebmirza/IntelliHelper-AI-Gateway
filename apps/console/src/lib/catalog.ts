import { ApiError } from "./api/errors";
import { rest } from "./api/singleton";
import type { KeyMeta, Project, Team } from "../types";

export interface TeamWithProjects {
  team: Team;
  projects: Project[];
}

export interface ScopeCatalog {
  teams: Team[];
  projects: Project[];
  keys: { key: KeyMeta; project: Project }[];
}

async function readable<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) return null;
    throw err;
  }
}

export async function loadTeamsWithProjects(orgId: string): Promise<TeamWithProjects[]> {
  const teams = await rest.teams(orgId);
  const lists = await Promise.all(teams.map((team) => readable(rest.projects(team.id))));
  return teams.map((team, index) => ({ team, projects: lists[index] ?? [] }));
}

export async function loadScopeCatalog(orgId: string): Promise<ScopeCatalog> {
  const teams = await rest.teams(orgId);
  const projectLists = await Promise.all(teams.map((team) => readable(rest.projects(team.id))));
  const projects = projectLists.flatMap((list) => list ?? []);
  const keyLists = await Promise.all(projects.map((project) => readable(rest.keys(project.id))));
  const keys = projects.flatMap((project, index) =>
    (keyLists[index] ?? []).map((key) => ({ key, project })),
  );
  return { teams, projects, keys };
}
