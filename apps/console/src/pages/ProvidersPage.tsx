import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import {
  useCreateCredentialMutation,
  useCreateDeploymentMutation,
  useCredentialsQuery,
  useDeleteCredentialMutation,
  useDeploymentsQuery,
  useSetDeploymentEnabledMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { CAPABILITIES, PROVIDERS, type Capability, type ProviderName } from "../types";

import { Button } from "../ui-kit/components/ui/button";
import { Input } from "../ui-kit/components/ui/input";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import { PasswordInput } from "../ui-kit/components/ui/password-input";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import {
  TypographyH2,
  TypographyH3,
  TypographyH4,
} from "../ui-kit/components/ui/typography";

export function ProvidersPage() {
  const { me, orgId } = useSession();
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<ProviderName>("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [anthropicVersion, setAnthropicVersion] = useState("");
  const [credentialError, setCredentialError] = useState<string | null>(null);

  const [credentialId, setCredentialId] = useState("");
  const [providerModel, setProviderModel] = useState("");
  const [capability, setCapability] = useState<Capability>("text.chat");
  const [deploymentError, setDeploymentError] = useState<string | null>(null);

  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const createCredentialMutation = useCreateCredentialMutation(orgId);
  const deleteCredential = useDeleteCredentialMutation(orgId);
  const createDeploymentMutation = useCreateDeploymentMutation(orgId);
  const setDeploymentEnabled = useSetDeploymentEnabledMutation(orgId);

  const canWriteCredentials = Boolean(
    me && orgId && allowsAnyTeam(me, "credential.create", orgId),
  );
  const canWriteDeployments = Boolean(
    me && orgId && allowsAnyTeam(me, "deployment.write", orgId),
  );
  const credentialNames = new Map(
    (credentials.data ?? []).map((credential) => [credential.id, credential.name]),
  );

  async function createCredential(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setCredentialError(null);
    createCredentialMutation.mutate(
      {
        name,
        provider,
        base_url: baseUrl,
        secret,
        anthropic_version_default: anthropicVersion.trim() ? anthropicVersion.trim() : null,
      },
      {
        onSuccess: () => {
          setName("");
          setBaseUrl("");
          setSecret("");
          setAnthropicVersion("");
        },
        onError: (err) => setCredentialError(errorMessage(err)),
      },
    );
  }

  function removeCredential(id: string) {
    setCredentialError(null);
    deleteCredential.mutate(id, { onError: (err) => setCredentialError(errorMessage(err)) });
  }

  function createDeployment(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setDeploymentError(null);
    createDeploymentMutation.mutate(
      {
        credential_id: credentialId,
        provider_model: providerModel,
        capability,
      },
      {
        onSuccess: () => setProviderModel(""),
        onError: (err) => setDeploymentError(errorMessage(err)),
      },
    );
  }

  function toggleDeployment(id: string, enabled: boolean) {
    setDeploymentError(null);
    setDeploymentEnabled.mutate(
      { id, enabled },
      { onError: (err) => setDeploymentError(errorMessage(err)) },
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <TypographyH2 className="border-0 pb-0 text-2xl">Providers</TypographyH2>

      <TypographyH3 className="text-xl">Credentials</TypographyH3>
      {credentials.loading ? <Loading /> : null}
      {credentials.error ? (
        <ErrorBanner message={credentials.error} onRetry={credentials.reload} />
      ) : null}
      {!credentials.loading && !credentials.error && credentials.data?.length === 0 ? (
        <EmptyState>Add a provider.</EmptyState>
      ) : null}
      {credentials.data && credentials.data.length > 0 ? (
        <Table>
          <TableCaption>Provider credentials</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Provider</TableHead>
              <TableHead scope="col">Base URL</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {credentials.data.map((credential) => (
              <TableRow key={credential.id}>
                <TableCell>{credential.name}</TableCell>
                <TableCell>{credential.provider}</TableCell>
                <TableCell>{credential.base_url}</TableCell>
                <TableCell>
                  {canWriteCredentials ? (
                    <Button type="button" onClick={() => removeCredential(credential.id)}>
                      Delete
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      {canWriteCredentials ? (
        <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void createCredential(event)}>
          <TypographyH4 className="text-base">Add a credential</TypographyH4>
          <Field id="credential-name" label="Name">
            <Input
              id="credential-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </Field>
          <Field id="credential-provider" label="Provider">
            <NativeSelect
              id="credential-provider"
              value={provider}
              onChange={(event) => setProvider(event.target.value as ProviderName)}
            >
              {PROVIDERS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field id="credential-base-url" label="Base URL" hint="https, no userinfo, no query.">
            <Input
              id="credential-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              required
            />
          </Field>
          <Field id="credential-secret" label="Secret" hint="Stored encrypted. Never returned.">
            <PasswordInput
              id="credential-secret"
              autoComplete="off"
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              required
            />
          </Field>
          <Field
            id="credential-anthropic-version"
            label="Default anthropic-version"
            hint="Optional. Anthropic deployments only."
          >
            <Input
              id="credential-anthropic-version"
              value={anthropicVersion}
              onChange={(event) => setAnthropicVersion(event.target.value)}
            />
          </Field>
          {credentialError ? (
            <FormError>{credentialError}</FormError>
          ) : null}
          <Button type="submit" disabled={createCredentialMutation.isPending} variant="primary">
            Save credential
          </Button>
        </form>
      ) : null}

      <TypographyH3 className="text-xl">Deployments</TypographyH3>
      {deployments.loading ? <Loading /> : null}
      {deployments.error ? (
        <ErrorBanner message={deployments.error} onRetry={deployments.reload} />
      ) : null}
      {!deployments.loading && !deployments.error && deployments.data?.length === 0 ? (
        <EmptyState>No deployments. Add a credential, then a deployment.</EmptyState>
      ) : null}
      {deployments.data && deployments.data.length > 0 ? (
        <Table>
          <TableCaption>Deployments</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Provider model</TableHead>
              <TableHead scope="col">Capability</TableHead>
              <TableHead scope="col">Credential</TableHead>
              <TableHead scope="col">Enabled</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deployments.data.map((deployment) => (
              <TableRow key={deployment.id}>
                <TableCell>{deployment.provider_model}</TableCell>
                <TableCell>{deployment.capability}</TableCell>
                <TableCell>{credentialNames.get(deployment.credential_id) ?? deployment.credential_id}</TableCell>
                <TableCell>{deployment.enabled ? "yes" : "no"}</TableCell>
                <TableCell>
                  {canWriteDeployments ? (
                    <Button
                      type="button"
                      onClick={() => toggleDeployment(deployment.id, !deployment.enabled)}
                    >
                      {deployment.enabled ? "Disable" : "Enable"}
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      {canWriteDeployments ? (
        <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void createDeployment(event)}>
          <TypographyH4 className="text-base">Add a deployment</TypographyH4>
          <Field id="deployment-credential" label="Credential">
            <NativeSelect
              id="deployment-credential"
              value={credentialId}
              onChange={(event) => setCredentialId(event.target.value)}
              required
            >
              <option value="">Select a credential</option>
              {(credentials.data ?? []).map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {credential.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field id="deployment-model" label="Provider model">
            <Input
              id="deployment-model"
              value={providerModel}
              onChange={(event) => setProviderModel(event.target.value)}
              required
            />
          </Field>
          <Field id="deployment-capability" label="Capability">
            <NativeSelect
              id="deployment-capability"
              value={capability}
              onChange={(event) => setCapability(event.target.value as Capability)}
            >
              {CAPABILITIES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {deploymentError ? (
            <FormError>{deploymentError}</FormError>
          ) : null}
          <Button type="submit" disabled={createDeploymentMutation.isPending || !credentialId} variant="primary">
            Save deployment
          </Button>
        </form>
      ) : null}
    </section>
  );
}
