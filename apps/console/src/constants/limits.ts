export const limits = {
  header: {
    title: "Limits",
    description:
      "Optional caps. With none set, requests and spend are unlimited. A limit applies to the organization, team, project, or key you pick.",
  },
  thisOrganization: "This organization",
  projectOption: (name: string, environment: string) => `${name} (${environment})`,
  keyOption: (project: string, key: string) => `${project} / ${key}`,
  scopeLabel: "Scope",
  scopeOptions: {
    org: "Organization",
    team: "Team",
    project: "Project",
    key: "Key",
  },
  targetLabel: "Target",
  emptyScope: "Nothing to limit at this scope yet.",
  restricted: "You can review limits on a team or project you belong to.",
  rateLimitsTitle: "Rate limits",
  emptyRateLimits: "No limits. This dimension is uncapped.",
  budgetsTitle: "Budgets",
  emptyBudgets: "No budget. Spend is not capped.",
  budgetsCaption: "Budgets for this scope",
  columns: {
    period: "Period",
    amount: "Amount (USD)",
    action: "Action",
  },
  delete: "Delete",
  deleteConfirm: (period: string) =>
    `Delete the ${period} budget? Spend for that period is uncapped until you set a new one.`,
  setBudget: "Set a budget",
  periodLabel: "Period",
  periodHint: "UTC.",
  periodOptions: {
    day: "day",
    month: "month",
  },
  amountLabel: "Amount (USD)",
  amountHint: "Dollars, such as 10 or 10.50.",
  amountPlaceholder: "10.00",
  amountInvalid: "Enter a budget in dollars, such as 10 or 10.50.",
  saveBudget: "Save budget",
} as const;

export const rateLimit = {
  rpmLabel: "Requests per minute",
  tpmLabel: "Tokens per minute",
  concurrentLabel: "Max concurrent (per gateway process)",
  noCapHint: "Leave empty for no cap.",
  save: "Save limits",
  delete: "Delete limits",
  invalid: "Enter a whole number greater than zero, or leave the field empty.",
  empty: "Set at least one limit, or delete the limits.",
  deleteConfirm: "Delete these rate limits? Requests are uncapped until you set new ones.",
} as const;
