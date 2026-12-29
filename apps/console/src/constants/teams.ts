export const teams = {
  header: {
    title: "Teams",
    description:
      "A team owns projects. Put people who share the same apps in one team, then create a project for each app.",
  },
  empty: "Projects live inside a team. Create the first team to get started.",
  tableCaption: "Teams in this organization",
  columns: {
    name: "Name",
    slug: "Slug",
  },
  nameLabel: "Name",
  slugLabel: "Slug",
  slugHint: "Lowercase letters, digits, and single hyphens.",
  create: "Create team",
  dialog: {
    title: "Create a team",
    description: "Name the group that will own projects. People who share the same apps belong in one team.",
    cancel: "Cancel",
    save: "Create team",
  },
  membersTitle: "Team members",
  teamLabel: "Team",
  selectTeam: "Select a team",
  noMembers: "No members yet.",
  membersCaption: "Members of the selected team",
  memberColumns: {
    email: "Email",
    role: "Role",
  },
} as const;
