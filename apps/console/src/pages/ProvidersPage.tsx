import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { CAPABILITIES, PROVIDERS, type Capability, type ProviderName } from "../types";
import { useAsync } from "../useAsync";

export function ProvidersPage() {
  const { me, orgId } = useSession();
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<ProviderName>("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [anthropicVersion, setAnthropicVersion] = useState("");
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [savingCredential, setSavingCredential] = useState(false);

  const [credentialId, setCredentialId] = useState("");
  const [providerModel, setProviderModel] = useState("");
  const [capability, setCapability] = useState<Capability>("text.chat");
  const [deploymentError, setDeploymentError] = useState<string | null>(null);
  const [savingDeployment, setSavingDeployment] = useState(false);

  const credentials = useAsync(
    () => (orgId ? api.credentials(orgId) : Promise.resolve([])),
    [orgId],
  );
  const deployments = useAsync(
    () => (orgId ? api.deployments(orgId) : Promise.resolve([])),
    [orgId],
  );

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
    setSavingCredential(true);
    setCredentialError(null);
    try {
      await api.createCredential(orgId, {
        name,
        provider,
        base_url: baseUrl,
        secret,
        anthropic_version_default: anthropicVersion.trim() ? anthropicVersion.trim() : null,
      });
      setName("");
      setBaseUrl("");
      setSecret("");
      setAnthropicVersion("");
      credentials.reload();
    } catch (err) {
      setCredentialError(errorMessage(err));
    } finally {
      setSavingCredential(false);
    }
  }

  async function removeCredential(id: string) {
    setCredentialError(null);
    try {
      await api.deleteCredential(id);
      credentials.reload();
    } catch (err) {
      setCredentialError(errorMessage(err));
    }
  }

  async function createDeployment(event: FormEvent) {
    event.preventDefault();
    if (!orgId) {
      return;
    }
    setSavingDeployment(true);
    setDeploymentError(null);
    try {
      await api.createDeployment(orgId, {
        credential_id: credentialId,
        provider_model: providerModel,
        capability,
      });
      setProviderModel("");
      deployments.reload();
    } catch (err) {
      setDeploymentError(errorMessage(err));
    } finally {
      setSavingDeployment(false);
    }
  }

  async function toggleDeployment(id: string, enabled: boolean) {
    setDeploymentError(null);
    try {
      await api.setDeploymentEnabled(id, enabled);
      deployments.reload();
    } catch (err) {
      setDeploymentError(errorMessage(err));
    }
  }

  return (
    <section>
      <h2>Providers</h2>

      <h3>Credentials</h3>
      {credentials.loading ? <Loading /> : null}
      {credentials.error ? (
        <ErrorBanner message={credentials.error} onRetry={credentials.reload} />
      ) : null}
      {!credentials.loading && !credentials.error && credentials.data?.length === 0 ? (
        <EmptyState>Add a provider.</EmptyState>
      ) : null}
      {credentials.data && credentials.data.length > 0 ? (
        <table>
          <caption>Provider credentials</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Provider</th>
              <th scope="col">Base URL</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {credentials.data.map((credential) => (
              <tr key={credential.id}>
                <td>{credential.name}</td>
                <td>{credential.provider}</td>
                <td>{credential.base_url}</td>
                <td>
                  {canWriteCredentials ? (
                    <button type="button" onClick={() => void removeCredential(credential.id)}>
                      Delete
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {canWriteCredentials ? (
        <form onSubmit={(event) => void createCredential(event)}>
          <h4>Add a credential</h4>
          <Field id="credential-name" label="Name">
            <input
              id="credential-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </Field>
          <Field id="credential-provider" label="Provider">
            <select
              id="credential-provider"
              value={provider}
              onChange={(event) => setProvider(event.target.value as ProviderName)}
            >
              {PROVIDERS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </Field>
          <Field id="credential-base-url" label="Base URL" hint="https, no userinfo, no query.">
            <input
              id="credential-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              required
            />
          </Field>
          <Field id="credential-secret" label="Secret" hint="Stored encrypted. Never returned.">
            <input
              id="credential-secret"
              type="password"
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
            <input
              id="credential-anthropic-version"
              value={anthropicVersion}
              onChange={(event) => setAnthropicVersion(event.target.value)}
            />
          </Field>
          {credentialError ? (
            <p className="state error" role="alert">
              {credentialError}
            </p>
          ) : null}
          <button type="submit" disabled={savingCredential}>
            Save credential
          </button>
        </form>
      ) : null}

      <h3>Deployments</h3>
      {deployments.loading ? <Loading /> : null}
      {deployments.error ? (
        <ErrorBanner message={deployments.error} onRetry={deployments.reload} />
      ) : null}
      {!deployments.loading && !deployments.error && deployments.data?.length === 0 ? (
        <EmptyState>No deployments. Add a credential, then a deployment.</EmptyState>
      ) : null}
      {deployments.data && deployments.data.length > 0 ? (
        <table>
          <caption>Deployments</caption>
          <thead>
            <tr>
              <th scope="col">Provider model</th>
              <th scope="col">Capability</th>
              <th scope="col">Credential</th>
              <th scope="col">Enabled</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {deployments.data.map((deployment) => (
              <tr key={deployment.id}>
                <td>{deployment.provider_model}</td>
                <td>{deployment.capability}</td>
                <td>{credentialNames.get(deployment.credential_id) ?? deployment.credential_id}</td>
                <td>{deployment.enabled ? "yes" : "no"}</td>
                <td>
                  {canWriteDeployments ? (
                    <button
                      type="button"
                      onClick={() => void toggleDeployment(deployment.id, !deployment.enabled)}
                    >
                      {deployment.enabled ? "Disable" : "Enable"}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {canWriteDeployments ? (
        <form onSubmit={(event) => void createDeployment(event)}>
          <h4>Add a deployment</h4>
          <Field id="deployment-credential" label="Credential">
            <select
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
            </select>
          </Field>
          <Field id="deployment-model" label="Provider model">
            <input
              id="deployment-model"
              value={providerModel}
              onChange={(event) => setProviderModel(event.target.value)}
              required
            />
          </Field>
          <Field id="deployment-capability" label="Capability">
            <select
              id="deployment-capability"
              value={capability}
              onChange={(event) => setCapability(event.target.value as Capability)}
            >
              {CAPABILITIES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </Field>
          {deploymentError ? (
            <p className="state error" role="alert">
              {deploymentError}
            </p>
          ) : null}
          <button type="submit" disabled={savingDeployment || !credentialId}>
            Save deployment
          </button>
        </form>
      ) : null}
    </section>
  );
}
