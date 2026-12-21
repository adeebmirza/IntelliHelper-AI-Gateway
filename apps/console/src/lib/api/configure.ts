import { createApiClient } from "./client";
import { configureApi } from "./singleton";

function browserCsrfToken(): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(/(?:^|;\s*)ih_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1] ?? "") : null;
}

configureApi(
  createApiClient({
    baseUrl: "",
    getCsrfToken: browserCsrfToken,
  }),
);
