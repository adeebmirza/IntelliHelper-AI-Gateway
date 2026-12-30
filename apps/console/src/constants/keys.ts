export const keys = {
  header: {
    title: "API keys",
    description:
      "Give each app its own key. The secret is shown once, then only the prefix remains. Send it as a Bearer token to the gateway.",
  },
  issueKey: "Issue key",
  createProjectFirst: "Create a project to issue a key.",
  projectLabel: "Project",
  allApiKeys: "All API keys",
  projectKeyStatus: (count: number) => {
    if (count === 0) {
      return "This project has no API key.";
    }
    if (count === 1) {
      return "This project has an API key.";
    }
    return `This project has ${count} API keys.`;
  },
  projectsWithoutKeys: (projects: string) => `No API key: ${projects}.`,
  everyProjectHasKey: "Every project has an API key.",
  emptyAll: "No API keys yet. Issue one for the app that will call the gateway.",
  emptySelected: "No keys yet. Issue one for the app that will call the gateway.",
  columns: {
    project: "Project",
    name: "Name",
    prefix: "Prefix",
    created: "Created",
    expires: "Expires",
    models: "Models",
    spend: "Spend",
    status: "Status",
    action: "Action",
  },
  never: "Never",
  revoked: (when: string) => `Revoked ${when}`,
  active: "Active",
  edit: "Edit",
  revoke: "Revoke",
  bearerNote: "Calls use Authorization: Bearer and a model name from Routes.",
  projectOption: (team: string, project: string) => `${team} / ${project}`,
  allModels: "All models",
  modelLabel: (list: string[] | null) => {
    if (!list || list.length === 0) {
      return "All models";
    }
    if (list.length <= 2) {
      return list.join(", ");
    }
    return `${list.slice(0, 2).join(", ")} +${list.length - 2}`;
  },
  spend: {
    unavailable: "—",
    quotaUnavailable: (monthSpent: string) => `${monthSpent} this month · Quota unavailable`,
    unlimited: (monthSpent: string) => `${monthSpent} this month · Unlimited`,
    month: (spent: string, amount: string) => `${spent} of ${amount} this month`,
    day: (spent: string, amount: string) => `${spent} of ${amount} today`,
    separator: " · ",
  },
  modelPicker: {
    label: "Models",
    hint: "Search the models published for the projects this key covers. Leave them unchecked to allow every one of those models.",
    placeholder: "Search models",
    loading: "Loading published models.",
    empty: "No models are published for this project yet. This key can call every model you publish later.",
    noMatch: "No model matches that search.",
  },
  spendLimitInvalid: "Enter a spend limit in dollars, such as 10 or 10.50.",
  issuedBudgetFailed: (message: string) =>
    `${message} The key was issued. The spend limit was not saved.`,
  revokeConfirm: (name: string) =>
    `Revoke “${name}”? Apps using this key will stop immediately.`,
  dialog: {
    editTitle: "Edit key",
    issueTitle: "Issue a key",
    editDescription:
      "Change the models this key can call and its spend limit. The secret stays the same.",
    issueDescription:
      "Name it after the app that will use it. Choose every project, specific projects, or whole teams. The secret is shown once, then only the prefix remains.",
    scopeLabel: "Covers",
    scopeProjects: "Specific projects",
    scopeTeams: "Teams",
    scopeAll: "All projects",
    scopeProjectsHint: "The key calls models published on the projects you select.",
    scopeTeamsHint: "The key calls models published on every project in the teams you select.",
    scopeAllHint: "The key calls models published on every project you can issue a key for.",
    environmentLabel: "Environment",
    environmentHint: "A key stays in one environment. Development and production cannot share a key.",
    environmentDevelopment: "Development",
    environmentProduction: "Production",
    mixedEnvironment: "These projects are in more than one environment. Choose one.",
    nameLabel: "Name",
    nameHint: "The app that will send this key, such as the mobile app.",
    expiresLabel: "Expires on",
    expiresHint: "Optional. UTC date.",
    monthlyLabel: "Monthly spend limit",
    monthlyHint:
      "USD. Leave empty for no monthly cap. Spend resets on the first day of the month, UTC.",
    monthlyPlaceholder: "10.00",
    dailyLabel: "Daily spend limit",
    dailyHint: "USD. Leave empty for no daily cap. Spend resets at 00:00 UTC.",
    dailyPlaceholder: "2.00",
    cancel: "Cancel",
    save: "Save",
    issue: "Issue key",
  },
} as const;
