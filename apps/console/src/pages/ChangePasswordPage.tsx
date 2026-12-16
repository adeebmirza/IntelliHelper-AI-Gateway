import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";

import { api, errorMessage } from "../api";
import { Field } from "../components/States";
import { useSession } from "../session";

export function ChangePasswordPage() {
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await api.changePassword(current, next);
      setCurrent("");
      setNext("");
      await refresh();
      navigate("/teams", { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="centered">
      <h1>Change your password</h1>
      <p>The first sign-in uses a generated password. Replace it before you continue.</p>
      <form onSubmit={(event) => void submit(event)}>
        <Field id="current-password" label="Current password">
          <input
            id="current-password"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            required
          />
        </Field>
        <Field id="new-password" label="New password" hint="At least 12 characters.">
          <input
            id="new-password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            value={next}
            onChange={(event) => setNext(event.target.value)}
            required
          />
        </Field>
        {error ? (
          <p className="state error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={submitting}>
          Save password
        </button>
      </form>
    </main>
  );
}
