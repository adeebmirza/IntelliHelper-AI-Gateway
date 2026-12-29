import { useState, type SubmitEvent } from "react";
import { useNavigate } from "react-router-dom";

import { errorMessage } from "../lib/api/errors";
import { rest } from "../lib/api/singleton";
import { Field, FormError } from "../components/States";
import { TEXT } from "../constants";
import { useSession } from "../session";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { PasswordInput } from "../ui-kit/components/ui/password-input";

export function ChangePasswordPage() {
  const { refresh } = useSession();
  const navigate = useNavigate();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await rest.changePassword(current, next);
      setCurrent("");
      setNext("");
      await refresh();
      navigate("/", { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{TEXT.changePassword.title}</CardTitle>
          <CardDescription>{TEXT.changePassword.description}</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
            <Field id="current-password" label={TEXT.changePassword.currentLabel}>
              <PasswordInput
                id="current-password"
                autoComplete="current-password"
                value={current}
                onChange={(event) => setCurrent(event.target.value)}
                required
              />
            </Field>
            <Field
              id="new-password"
              label={TEXT.changePassword.newLabel}
              hint={TEXT.changePassword.newHint}
            >
              <PasswordInput
                id="new-password"
                autoComplete="new-password"
                minLength={12}
                value={next}
                onChange={(event) => setNext(event.target.value)}
                required
              />
            </Field>
            {error ? <FormError>{error}</FormError> : null}
            <Button type="submit" variant="primary" disabled={submitting}>
              {TEXT.changePassword.save}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
