export const projects = {
  header: {
    title: "Projects",
    description:
      "A project is one app. Its API keys and routes stay together, and development keys cannot be used as production keys.",
  },
  createTeamFirst: "Create a team first. Projects live inside a team.",
  teamLabel: "Team",
  selectTeam: "Select a team",
  empty: "Create a project to issue a key.",
  tableCaption: (teamName: string) => `Projects in ${teamName}`,
  columns: {
    name: "Name",
    slug: "Slug",
    environment: "Environment",
  },
  environmentDevelopmentShort: "Development",
  environmentProductionShort: "Production",
  create: "Create project",
  dialog: {
    title: "Create a project",
    description:
      "Name the app and choose development or production. The environment stays fixed after the project is created.",
    nameLabel: "Name",
    slugLabel: "Slug",
    slugHint: "Lowercase letters, digits, and single hyphens.",
    environmentLabel: "Environment",
    environmentHint: "The environment cannot be changed after the project is created.",
    environmentDevelopment: "Development — for trying calls",
    environmentProduction: "Production — for live apps",
    cancel: "Cancel",
    save: "Create project",
  },
} as const;
