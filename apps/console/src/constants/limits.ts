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
  rateLimitsTitle: "Rate limits",
  emptyRateLimits: "No limits. This dimension is uncapped.",
  budgetsTitle: "Budgets",
  emptyBudgets: "No budget. Spend is not capped.",
  budgetsCaption: "Budgets for this scope",
  columns: {
    period: "Period",
    amount: "Amount (micro-USD)",
    action: "Action",
  },
  delete: "Delete",
  setBudget: "Set a budget",
  periodLabel: "Period",
  periodHint: "UTC.",
  periodOptions: {
    day: "day",
    month: "month",
  },
  amountLabel: "Amount (micro-USD)",
  saveBudget: "Save budget",
} as const;

export const rateLimit = {
  rpmLabel: "Requests per minute",
  tpmLabel: "Tokens per minute",
  concurrentLabel: "Max concurrent (per gateway process)",
  noCapHint: "Leave empty for no cap.",
  save: "Save limits",
  delete: "Delete limits",
} as const;
