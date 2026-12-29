export const app = {
  name: "IntelliHelper",
  title: "IntelliHelper Gateway",
  tagline: "Model gateway",
  loadError: "The console could not load.",
  logoAlt: "IntelliHelper",
} as const;

export const layout = {
  signOut: "Sign out",
  noOrganization: "No organization",
  organization: "Organization",
  nav: {
    groups: {
      start: "Start",
      callModel: "Call a model",
      activity: "Activity",
      access: "Access",
    },
    links: {
      getStarted: "Get started",
      providers: "Providers",
      searchTools: "Search tools",
      models: "Models",
      routes: "Routes",
      apiKeys: "API keys",
      usage: "Analytics",
      logs: "Logs",
      projects: "Projects",
      teams: "Teams",
      limits: "Limits",
      audit: "Audit",
    },
  },
} as const;

export const showOnce = {
  title: "Copy this key now",
  description: "This is the only time the key is shown. It cannot be shown again.",
  confirm: "I have copied it",
} as const;
