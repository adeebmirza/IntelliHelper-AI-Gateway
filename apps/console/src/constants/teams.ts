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
  membersDescription:
    "Add a teammate by email. A new person gets a link to choose a name and password. Someone who already belongs to this organization is added to the team right away.",
  teamLabel: "Team",
  selectTeam: "Select a team",
  noMembers: "No members yet. Add a teammate to give someone access to this team's projects.",
  membersCaption: "Members of the selected team",
  memberColumns: {
    email: "Email",
    role: "Role",
  },
  roles: {
    team_admin: "Team admin",
    developer: "Developer",
    viewer: "Viewer",
  },
  invite: {
    open: "Add teammate",
    title: "Add a teammate",
    description: "They join this team. New people use the link. People already in the organization are added now.",
    emailLabel: "Email",
    roleLabel: "Role",
    roleHint: "Team admins manage the team. Developers call models. Viewers can look, not change.",
    cancel: "Cancel",
    save: "Add teammate",
    linkLabel: "Invitation link",
    linkHint: "Share this link. It expires in 7 days and works once.",
    copy: "Copy link",
    done: "Done",
    added: (email: string) => `${email} is on this team.`,
  },
} as const;
