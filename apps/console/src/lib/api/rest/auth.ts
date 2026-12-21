import type { Me } from "../../../types";
import type { RestTransport } from "./transport";

export function createAuthRest({ api }: RestTransport) {
  return {
    login: (email: string, password: string) =>
      api<{ user_id: string; must_change_password: boolean }>("/api/v1/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      }),

    logout: () => api<void>("/api/v1/logout", { method: "POST", parseJson: false }),

    me: () => api<Me>("/api/v1/me"),

    changePassword: (currentPassword: string, newPassword: string) =>
      api<{ must_change_password: boolean }>("/api/v1/me/password", {
        method: "POST",
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      }),
  };
}
