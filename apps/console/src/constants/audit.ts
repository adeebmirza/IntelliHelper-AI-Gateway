export const audit = {
  header: {
    title: "Audit",
    description:
      "Who changed keys, routes, providers, and limits. This is configuration history, not model traffic.",
  },
  noPermission: "You do not have permission to read the audit log.",
  actionLabel: "Action",
  actionHint: "Optional. Exact action name, for example key.create.",
  apply: "Apply",
  clear: "Clear",
  empty: "No events.",
  emptyHint: "Creating a key, route, or provider writes a row here.",
  caption: "Control-plane changes in this organization",
  columns: {
    time: "Time",
    action: "Action",
    targetType: "Target type",
    targetId: "Target id",
    actor: "Actor",
    ip: "IP",
    metadata: "Metadata",
  },
  loadingOlder: "Loading older…",
  loadOlder: "Load older",
} as const;
