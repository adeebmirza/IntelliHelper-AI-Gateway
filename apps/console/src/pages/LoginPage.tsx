import { useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";

import { api, errorMessage } from "../api";
import { BrandLogo } from "../components/BrandLogo";
import { Field, FormError } from "../components/States";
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
    <main className="flex min-h-svh items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2">
            <BrandLogo size="lg" />
          </div>
          <CardTitle>IntelliHelper Gateway</CardTitle>
          <CardDescription>
            Sign in to connect providers, publish models, and see what your apps called.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
            <Field id="login-email" label="Email">
              <Input
                id="login-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </Field>
            <Field id="login-password" label="Password">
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
              Sign in
            </Button>
          </form>
          <Separator />
          <p className="text-sm text-muted-foreground">
            Use single sign-on only if your administrator gave you an organization slug.
          </p>
          <form className="flex flex-col gap-4" method="get" action="/api/v1/auth/oidc/login">
            <Field id="sso-org" label="Organization" hint="The slug your administrator gave you.">
              <Input
                id="sso-org"
                name="org"
                value={org}
                onChange={(event) => setOrg(event.target.value)}
                required
              />
            </Field>
            <Button type="submit" variant="outline">
              Continue with SSO
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
