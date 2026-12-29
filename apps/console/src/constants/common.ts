export const common = {
  dash: "—",
  ellipsis: "…",
  emptyJson: "{}",
  usdPrefix: "$",
  invalid: "invalid",
  search: "Search",
  noMatch: "Nothing matches that search.",
} as const;

export const states = {
  loading: "Loading",
  retry: "Retry",
} as const;

export const errors = {
  requestFailed: (status: number) => `The request failed (${status}).`,
  unknown: "Something went wrong.",
  timeout: "The request took too long. Try again.",
  internal: {
    missingRoot: "root element is missing",
    missingSessionProvider: "useSession must be used inside SessionProvider",
    unconfiguredApi:
      "API client is not configured. Call configureApi(createApiClient(...)) at app startup.",
    missingThemeProvider: "useTheme must be used within a ThemeProvider",
    missingSidebarProvider: "useSidebar must be used within a SidebarProvider.",
  },
} as const;

export const errorBoundary = {
  title: "Something went wrong",
  description: "The console hit an unexpected error. Reload the page to continue.",
  reload: "Reload",
} as const;

export const modeToggle = {
  switchToLight: "Switch to light mode",
  switchToDark: "Switch to dark mode",
} as const;
