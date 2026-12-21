import { useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";

import { api, errorMessage } from "../api";
import { Field } from "../components/States";
import { useSession } from "../session";

export function LoginPage() {
  const { status, refresh } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [org, setOrg] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (status === "ready") {
    return <Navigate to="/teams" replace />;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await api.login(email, password);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="centered">
      <h1>IntelliHelper Gateway</h1>
      <form onSubmit={(event) => void submit(event)}>
        <Field id="login-email" label="Email">
          <input
            id="login-email"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </Field>
        <Field id="login-password" label="Password">
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </Field>
        {error ? (
          <p className="state error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={submitting}>
          Sign in
        </button>
      </form>
      <form method="get" action="/api/v1/auth/oidc/login">
        <Field id="sso-org" label="Organization" hint="The slug your administrator gave you.">
          <input
            id="sso-org"
            name="org"
            value={org}
            onChange={(event) => setOrg(event.target.value)}
            required
          />
        </Field>
        <button type="submit">Continue with SSO</button>
      </form>
    </main>
  );
}
