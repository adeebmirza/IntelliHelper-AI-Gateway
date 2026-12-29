import { useState, type SubmitEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { BrandLogo } from "../components/BrandLogo";
import { Field, FormError } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { rest } from "../lib/api/singleton";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { Input } from "../ui-kit/components/ui/input";
import { PasswordInput } from "../ui-kit/components/ui/password-input";

export function JoinPage() {
  const { invitationId } = useParams();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [joined, setJoined] = useState(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!invitationId || !token) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await rest.acceptInvitation(invitationId, { token, name, password });
      setJoined(true);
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
          <div className="mb-2">
            <BrandLogo size="lg" />
          </div>
          <CardTitle>{joined ? TEXT.join.successTitle : TEXT.join.title}</CardTitle>
          <CardDescription>{joined ? TEXT.join.success : TEXT.join.description}</CardDescription>
        </CardHeader>
        <CardContent>
          {joined ? (
            <Button type="button" variant="primary" asChild>
              <Link to="/login">{TEXT.join.signIn}</Link>
            </Button>
          ) : !invitationId || !token ? (
            <FormError>{TEXT.join.missingToken}</FormError>
          ) : (
            <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
              <Field id="join-name" label={TEXT.join.nameLabel}>
                <Input
                  id="join-name"
                  autoComplete="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field id="join-password" label={TEXT.join.passwordLabel} hint={TEXT.join.passwordHint}>
                <PasswordInput
                  id="join-password"
                  autoComplete="new-password"
                  minLength={12}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
              </Field>
              {error ? <FormError>{error}</FormError> : null}
              <Button type="submit" variant="primary" disabled={submitting}>
                {TEXT.join.submit}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
