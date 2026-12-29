import { useState, type SubmitEvent } from "react";
import { Navigate } from "react-router-dom";

import { errorMessage } from "../lib/api/errors";
import { rest } from "../lib/api/singleton";
import { BrandLogo } from "../components/BrandLogo";
import { Field, FormError } from "../components/States";
import { TEXT } from "../constants";
import { useSession } from "../session";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { Input } from "../ui-kit/components/ui/input";
import { PasswordInput } from "../ui-kit/components/ui/password-input";
import { Separator } from "../ui-kit/components/ui/separator";

export function LoginPage() {
  const { status, refresh } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [org, setOrg] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (status === "ready") {
    return <Navigate to="/" replace />;
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await rest.login(email, password);
      await refresh();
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
          <CardTitle>{TEXT.login.title}</CardTitle>
          <CardDescription>{TEXT.login.description}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
            <Field id="login-email" label={TEXT.login.emailLabel}>
              <Input
                id="login-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </Field>
            <Field id="login-password" label={TEXT.login.passwordLabel}>
              <PasswordInput
                id="login-password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </Field>
            {error ? <FormError>{error}</FormError> : null}
            <Button type="submit" variant="primary" disabled={submitting}>
              {TEXT.login.signIn}
            </Button>
          </form>
          <Separator />
          <p className="text-sm text-muted-foreground">{TEXT.login.ssoNote}</p>
          <form className="flex flex-col gap-4" method="get" action="/api/v1/auth/oidc/login">
            <Field
              id="sso-org"
              label={TEXT.login.organizationLabel}
              hint={TEXT.login.organizationHint}
            >
              <Input
                id="sso-org"
                name="org"
                value={org}
                onChange={(event) => setOrg(event.target.value)}
                required
              />
            </Field>
            <Button type="submit" variant="outline">
              {TEXT.login.continueWithSso}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
