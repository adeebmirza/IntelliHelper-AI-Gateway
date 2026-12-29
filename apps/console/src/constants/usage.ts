export const usage = {
  header: {
    title: "Usage",
    description:
      "Requests and tokens the gateway recorded. Calls made before recording was turned on do not appear here.",
  },
  ranges: {
    all: "Last 90 days",
    day: "Last 24 hours",
    week: "Last 7 days",
  },
  projectLabel: "Project",
  allProjects: "All projects",
  rangeLabel: "Range",
  noPermission: "You do not have permission to read usage.",
  empty: "No traffic in this range.",
  emptyHint:
    "Make a call with an API key against a routed model, then refresh. Usage is grouped by project, key, and model.",
  cards: {
    requests: "Requests",
    inputTokens: "Input tokens",
    outputTokens: "Output tokens",
  },
  caption: "Usage by project, key, and model",
  columns: {
    project: "Project",
    key: "Key",
    model: "Model",
    requests: "Requests",
    inputTokens: "Input tokens",
    outputTokens: "Output tokens",
    cost: "Cost",
  },
} as const;
