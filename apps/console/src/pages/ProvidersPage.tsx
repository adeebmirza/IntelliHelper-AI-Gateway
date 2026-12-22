import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { errorMessage } from "../lib/api/errors";
import { formatCount } from "../lib/format";
import { providerLabel } from "../lib/labels";
import {
  useCreateCredentialMutation,
  useCredentialsQuery,
  useDeleteCredentialMutation,
  useDeploymentsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { PROVIDERS, type ProviderName } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Input } from "../ui-kit/components/ui/input";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import { PasswordInput } from "../ui-kit/components/ui/password-input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

const DEFAULT_BASE_URL: Partial<Record<ProviderName, string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
};

export function ProvidersPage() {
  const { me, orgId } = useSession();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<ProviderName>("openai_compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [anthropicVersion, setAnthropicVersion] = useState("");
  const [error, setError] = useState<string | null>(null);

  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const createCredential = useCreateCredentialMutation(orgId);
  const deleteCredential = useDeleteCredentialMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "credential.create", orgId));
  const anthropic = provider === "anthropic" || provider === "anthropic_compatible";

  const modelCount = new Map<string, number>();
  for (const deployment of deployments.data ?? []) {
    modelCount.set(deployment.credential_id, (modelCount.get(deployment.credential_id) ?? 0) + 1);
  }

  function chooseProvider(next: ProviderName) {
    setProvider(next);
    setBaseUrl((current) => {
      const known = Object.values(DEFAULT_BASE_URL);
      if (current === "" || known.includes(current)) {
        return DEFAULT_BASE_URL[next] ?? "";
      }
      return current;
    });
  }

  function closeForm() {
    setAdding(false);
    setError(null);
    setName("");
    setSecret("");
    setAnthropicVersion("");
  }

  function create(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setError(null);
    createCredential.mutate(
      {
        name,
        provider,
        base_url: baseUrl,
        secret,
        anthropic_version_default: anthropic && anthropicVersion.trim() ? anthropicVersion.trim() : null,
      },
      {
        onSuccess: () => closeForm(),
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  function remove(id: string, credentialName: string, models: number) {
    const extra =
      models > 0
        ? ` This also removes its ${formatCount(models)} ${models === 1 ? "model" : "models"} and any routes that use them.`
        : "";
    if (!window.confirm(`Delete “${credentialName}”?${extra}`)) {
      return;
    }
    deleteCredential.mutate(
      { id, cascade: models > 0 },
      { onError: (err) => setError(errorMessage(err)) },
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader
          title="Providers"
          description="A provider is one upstream API account. Add it here, then add the models that account can serve."
        />
        {canWrite ? (
          <Button type="button" variant="primary" onClick={() => setAdding(true)}>
            Add provider
          </Button>
        ) : null}
      </div>

      {credentials.loading ? <Loading /> : null}
      {credentials.error ? <ErrorBanner message={credentials.error} onRetry={credentials.reload} /> : null}
      {error && !adding ? <FormError>{error}</FormError> : null}

      {!credentials.loading && !credentials.error && credentials.data?.length === 0 ? (
        <EmptyState>No providers yet. Add the API account the gateway should call.</EmptyState>
      ) : null}

      {credentials.data && credentials.data.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">API</TableHead>
              <TableHead scope="col">Base URL</TableHead>
              <TableHead scope="col">Models</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {credentials.data.map((credential) => {
              const count = modelCount.get(credential.id) ?? 0;
              return (
                <TableRow key={credential.id}>
                  <TableCell className="font-medium">{credential.name}</TableCell>
                  <TableCell>{providerLabel(credential.provider)}</TableCell>
                  <TableCell className="max-w-sm truncate">{credential.base_url}</TableCell>
                  <TableCell>
                    <Link className="underline-offset-4 hover:underline" to={`/models?provider=${credential.id}`}>
                      {count === 0 ? "Add models" : `${formatCount(count)} models`}
                    </Link>
                  </TableCell>
                  <TableCell>
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => remove(credential.id, credential.name, count)}
                      >
                        Delete
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}

      {credentials.data && credentials.data.length > 0 ? (
        <TypographyMuted className="mt-0">
          The API key is stored encrypted and is not shown again. Models for a provider live on the Models page.
        </TypographyMuted>
      ) : null}

      <Dialog open={adding} onOpenChange={(open) => (open ? setAdding(true) : closeForm())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a provider</DialogTitle>
            <DialogDescription>
              Name the account, choose the API it speaks, and paste its key. You add models after this is saved.
            </DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={create}>
            <Field id="credential-name" label="Name" hint="A name you will recognize, such as Nebius or Production OpenAI.">
              <Input id="credential-name" value={name} onChange={(event) => setName(event.target.value)} required />
            </Field>
            <Field id="credential-provider" label="API">
              <NativeSelect
                id="credential-provider"
                value={provider}
                onChange={(event) => chooseProvider(event.target.value as ProviderName)}
              >
                {PROVIDERS.map((value) => (
                  <option key={value} value={value}>
                    {providerLabel(value)}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field id="credential-base-url" label="Base URL" hint="The API root, starting with https.">
              <Input
                id="credential-base-url"
                value={baseUrl}
                placeholder="https://api.example.com/v1"
                onChange={(event) => setBaseUrl(event.target.value)}
                required
              />
            </Field>
            <Field id="credential-secret" label="API key" hint="Stored encrypted. It cannot be shown again.">
              <PasswordInput
                id="credential-secret"
                autoComplete="off"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                required
              />
            </Field>
            {anthropic ? (
              <Field id="credential-anthropic-version" label="Anthropic version" hint="Optional. Leave blank to use the gateway default.">
                <Input
                  id="credential-anthropic-version"
                  value={anthropicVersion}
                  onChange={(event) => setAnthropicVersion(event.target.value)}
                />
              </Field>
            ) : null}
            {error ? <FormError>{error}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeForm}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={createCredential.isPending}>
                Save provider
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
