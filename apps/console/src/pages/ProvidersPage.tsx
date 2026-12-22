import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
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
import { Textarea } from "../ui-kit/components/ui/textarea";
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
  google_ai_studio: "https://generativelanguage.googleapis.com/v1beta/openai",
};

const SECRET_HINT: Partial<Record<ProviderName, string>> = {
  google_ai_studio:
    "A Gemini API key from Google AI Studio. It is sent as a bearer token. A service-account file is not this key.",
  vertex_ai:
    "An access token from gcloud auth print-access-token, or a service-account JSON key. A JSON key is exchanged for a short-lived token and is not sent upstream.",
  bedrock:
    "An Amazon Bedrock API key. The gateway calls bedrock-runtime with Authorization: Bearer. An IAM access key id is not this key.",
  bedrock_mantle:
    "An Amazon Bedrock API key. Most Mantle models use the /v1 prefix. Use /openai/v1 only when the model card says that path.",
};

export function ProvidersPage() {
  const { me, orgId } = useSession();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<ProviderName>("openai_compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [anthropicVersion, setAnthropicVersion] = useState("");
  const [gcpProject, setGcpProject] = useState("");
  const [gcpLocation, setGcpLocation] = useState("global");
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [mantleRoute, setMantleRoute] = useState<"v1" | "openai">("v1");
  const [error, setError] = useState<string | null>(null);

  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const createCredential = useCreateCredentialMutation(orgId);
  const deleteCredential = useDeleteCredentialMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "credential.create", orgId));
  const anthropic = provider === "anthropic" || provider === "anthropic_compatible";
  const vertex = provider === "vertex_ai";
  const bedrock = provider === "bedrock" || provider === "bedrock_mantle";
  const fixedEndpoint = provider === "google_ai_studio" || vertex || bedrock;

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
    setGcpProject("");
    setGcpLocation("global");
    setAwsRegion("us-east-1");
    setMantleRoute("v1");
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
        base_url: fixedEndpoint ? (DEFAULT_BASE_URL[provider] ?? "https://example.com") : baseUrl,
        secret,
        anthropic_version_default: anthropic && anthropicVersion.trim() ? anthropicVersion.trim() : null,
        gcp_project: vertex ? gcpProject.trim() : null,
        gcp_location: vertex ? gcpLocation.trim() : null,
        aws_region: bedrock ? awsRegion.trim() : null,
        mantle_route: provider === "bedrock_mantle" ? mantleRoute : null,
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
                  <TableCell>
                    <span className="inline-flex items-center gap-2">
                      <ProviderIcon provider={credential.provider} className="size-4 shrink-0" />
                      {providerLabel(credential.provider)}
                    </span>
                  </TableCell>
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
              <div className="flex items-center gap-2">
                <ProviderIcon provider={provider} className="size-5 shrink-0" />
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
              </div>
            </Field>
            {vertex ? (
              <>
                <Field id="credential-gcp-project" label="Google Cloud project" hint="The project id, not the project number.">
                  <Input
                    id="credential-gcp-project"
                    value={gcpProject}
                    placeholder="my-vertex-project"
                    onChange={(event) => setGcpProject(event.target.value)}
                    required
                  />
                </Field>
                <Field id="credential-gcp-location" label="Location" hint="global, or a region such as us-central1. This chooses the Vertex host.">
                  <Input
                    id="credential-gcp-location"
                    value={gcpLocation}
                    onChange={(event) => setGcpLocation(event.target.value)}
                    required
                  />
                </Field>
              </>
            ) : null}
            {bedrock ? (
              <Field id="credential-aws-region" label="AWS region" hint="The region in the Bedrock hostname.">
                <Input
                  id="credential-aws-region"
                  value={awsRegion}
                  placeholder="us-east-1"
                  onChange={(event) => setAwsRegion(event.target.value)}
                  required
                />
              </Field>
            ) : null}
            {provider === "bedrock_mantle" ? (
              <Field
                id="credential-mantle-route"
                label="Path prefix"
                hint="Most models use /v1. Switch to /openai/v1 when the model card says the model is not served on /v1."
              >
                <NativeSelect
                  id="credential-mantle-route"
                  value={mantleRoute}
                  onChange={(event) => setMantleRoute(event.target.value as "v1" | "openai")}
                >
                  <option value="v1">/v1</option>
                  <option value="openai">/openai/v1</option>
                </NativeSelect>
              </Field>
            ) : null}
            {fixedEndpoint ? null : (
              <Field id="credential-base-url" label="Base URL" hint="The API root, starting with https.">
                <Input
                  id="credential-base-url"
                  value={baseUrl}
                  placeholder="https://api.example.com/v1"
                  onChange={(event) => setBaseUrl(event.target.value)}
                  required
                />
              </Field>
            )}
            <Field
              id="credential-secret"
              label={vertex ? "Access token or service-account JSON" : "API key"}
              hint={SECRET_HINT[provider] ?? "Stored encrypted. It cannot be shown again."}
            >
              {vertex ? (
                <Textarea
                  id="credential-secret"
                  autoComplete="off"
                  value={secret}
                  rows={5}
                  onChange={(event) => setSecret(event.target.value)}
                  required
                />
              ) : (
                <PasswordInput
                  id="credential-secret"
                  autoComplete="off"
                  value={secret}
                  onChange={(event) => setSecret(event.target.value)}
                  required
                />
              )}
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
