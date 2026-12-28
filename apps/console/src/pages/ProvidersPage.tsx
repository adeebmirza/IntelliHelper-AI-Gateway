import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { SEARCH_ENGINES, searchEngineById } from "../constants/searchEngines";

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
  google_ai_studio: TEXT.providers.secretHints.google_ai_studio,
  vertex_ai: TEXT.providers.secretHints.vertex_ai,
  bedrock: TEXT.providers.secretHints.bedrock,
  bedrock_mantle: TEXT.providers.secretHints.bedrock_mantle,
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
  const [searchEngine, setSearchEngine] = useState("perplexity");
  const [searchOptions, setSearchOptions] = useState<Record<string, string>>({});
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
  const search = provider === "search";
  const engine = searchEngineById(searchEngine);

  const modelCount = new Map<string, number>();
  for (const deployment of deployments.data ?? []) {
    modelCount.set(deployment.credential_id, (modelCount.get(deployment.credential_id) ?? 0) + 1);
  }

  function chooseProvider(next: ProviderName) {
    setProvider(next);
    setBaseUrl((current) => {
      const known = [
        ...Object.values(DEFAULT_BASE_URL),
        ...SEARCH_ENGINES.map((item) => item.defaultBase),
      ];
      if (current !== "" && !known.includes(current)) {
        return current;
      }
      if (next === "search") {
        return searchEngineById(searchEngine)?.defaultBase ?? "";
      }
      return DEFAULT_BASE_URL[next] ?? "";
    });
  }

  function chooseEngine(next: string) {
    setSearchEngine(next);
    setSearchOptions({});
    setBaseUrl(searchEngineById(next)?.defaultBase ?? "");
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
    setSearchEngine("perplexity");
    setSearchOptions({});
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
        search_engine: search ? searchEngine : null,
        search_options: search ? searchOptions : null,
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
        ? TEXT.providers.deleteCascade(
            formatCount(models),
            models === 1 ? TEXT.providers.modelSingular : TEXT.providers.modelPlural,
          )
        : "";
    if (!window.confirm(TEXT.providers.deleteConfirm(credentialName, extra))) {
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
          title={TEXT.providers.header.title}
          description={TEXT.providers.header.description}
        />
        {canWrite ? (
          <Button type="button" variant="primary" onClick={() => setAdding(true)}>
            {TEXT.providers.addProvider}
          </Button>
        ) : null}
      </div>

      {credentials.loading ? <Loading /> : null}
      {credentials.error ? <ErrorBanner message={credentials.error} onRetry={credentials.reload} /> : null}
      {error && !adding ? <FormError>{error}</FormError> : null}

      {!credentials.loading && !credentials.error && credentials.data?.length === 0 ? (
        <EmptyState>{TEXT.providers.empty}</EmptyState>
      ) : null}

      {credentials.data && credentials.data.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.providers.columns.name}</TableHead>
              <TableHead scope="col">{TEXT.providers.columns.api}</TableHead>
              <TableHead scope="col">{TEXT.providers.columns.baseUrl}</TableHead>
              <TableHead scope="col">{TEXT.providers.columns.models}</TableHead>
              <TableHead scope="col">{TEXT.providers.columns.action}</TableHead>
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
                      {credential.search_engine
                        ? ` · ${searchEngineById(credential.search_engine)?.label ?? credential.search_engine}`
                        : ""}
                    </span>
                  </TableCell>
                  <TableCell className="max-w-sm truncate">{credential.base_url}</TableCell>
                  <TableCell>
                    <Link className="underline-offset-4 hover:underline" to={`/models?provider=${credential.id}`}>
                      {count === 0
                        ? TEXT.providers.addModels
                        : TEXT.providers.modelCount(formatCount(count))}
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
                        {TEXT.providers.delete}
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
        <TypographyMuted className="mt-0">{TEXT.providers.secretNote}</TypographyMuted>
      ) : null}

      <Dialog open={adding} onOpenChange={(open) => (open ? setAdding(true) : closeForm())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.providers.dialog.title}</DialogTitle>
            <DialogDescription>{TEXT.providers.dialog.description}</DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={create}>
            <Field
              id="credential-name"
              label={TEXT.providers.dialog.nameLabel}
              hint={TEXT.providers.dialog.nameHint}
            >
              <Input id="credential-name" value={name} onChange={(event) => setName(event.target.value)} required />
            </Field>
            <Field id="credential-provider" label={TEXT.providers.dialog.apiLabel}>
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
                <Field
                  id="credential-gcp-project"
                  label={TEXT.providers.dialog.gcpProjectLabel}
                  hint={TEXT.providers.dialog.gcpProjectHint}
                >
                  <Input
                    id="credential-gcp-project"
                    value={gcpProject}
                    placeholder={TEXT.providers.dialog.gcpProjectPlaceholder}
                    onChange={(event) => setGcpProject(event.target.value)}
                    required
                  />
                </Field>
                <Field
                  id="credential-gcp-location"
                  label={TEXT.providers.dialog.locationLabel}
                  hint={TEXT.providers.dialog.locationHint}
                >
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
              <Field
                id="credential-aws-region"
                label={TEXT.providers.dialog.awsRegionLabel}
                hint={TEXT.providers.dialog.awsRegionHint}
              >
                <Input
                  id="credential-aws-region"
                  value={awsRegion}
                  placeholder={TEXT.providers.dialog.awsRegionPlaceholder}
                  onChange={(event) => setAwsRegion(event.target.value)}
                  required
                />
              </Field>
            ) : null}
            {provider === "bedrock_mantle" ? (
              <Field
                id="credential-mantle-route"
                label={TEXT.providers.dialog.pathPrefixLabel}
                hint={TEXT.providers.dialog.pathPrefixHint}
              >
                <NativeSelect
                  id="credential-mantle-route"
                  value={mantleRoute}
                  onChange={(event) => setMantleRoute(event.target.value as "v1" | "openai")}
                >
                  <option value="v1">{TEXT.providers.dialog.pathPrefixV1}</option>
                  <option value="openai">{TEXT.providers.dialog.pathPrefixOpenai}</option>
                </NativeSelect>
              </Field>
            ) : null}
            {search ? (
              <Field
                id="credential-search-engine"
                label={TEXT.providers.dialog.searchEngineLabel}
                hint={TEXT.providers.dialog.searchEngineHint}
              >
                <NativeSelect
                  id="credential-search-engine"
                  value={searchEngine}
                  onChange={(event) => chooseEngine(event.target.value)}
                >
                  {SEARCH_ENGINES.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            {fixedEndpoint ? null : (
              <Field
                id="credential-base-url"
                label={TEXT.providers.dialog.baseUrlLabel}
                hint={search ? TEXT.providers.dialog.searchBaseHint : TEXT.providers.dialog.baseUrlHint}
              >
                <Input
                  id="credential-base-url"
                  value={baseUrl}
                  placeholder={TEXT.providers.dialog.baseUrlPlaceholder}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  required={!search || Boolean(engine?.baseRequired)}
                />
              </Field>
            )}
            {search
              ? engine?.fields.map((field) => (
                  <Field
                    key={field.name}
                    id={`credential-search-${field.name}`}
                    label={field.label}
                    hint={
                      field.name === "tool_name" ? TEXT.providers.dialog.searchToolHint : undefined
                    }
                  >
                    <Input
                      id={`credential-search-${field.name}`}
                      value={searchOptions[field.name] ?? ""}
                      placeholder={field.name === "tool_name" ? "web-search-tool___WebSearch" : undefined}
                      onChange={(event) =>
                        setSearchOptions((current) => ({ ...current, [field.name]: event.target.value }))
                      }
                      required={field.required}
                    />
                  </Field>
                ))
              : null}
            <Field
              id="credential-secret"
              label={
                vertex
                  ? TEXT.providers.dialog.secretTokenLabel
                  : engine?.basicAuth
                    ? TEXT.providers.dialog.secretBasicLabel
                    : TEXT.providers.dialog.secretKeyLabel
              }
              hint={
                engine?.basicAuth
                  ? TEXT.providers.dialog.searchBasicHint
                  : search && engine && !engine.keyRequired
                    ? searchEngine === "you_com"
                      ? TEXT.providers.dialog.searchYouHint
                      : TEXT.providers.dialog.searchKeyOptionalHint
                    : (SECRET_HINT[provider] ?? TEXT.providers.dialog.secretDefaultHint)
              }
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
                  required={!search || Boolean(engine?.keyRequired)}
                />
              )}
            </Field>
            {anthropic ? (
              <Field
                id="credential-anthropic-version"
                label={TEXT.providers.dialog.anthropicVersionLabel}
                hint={TEXT.providers.dialog.anthropicVersionHint}
              >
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
                {TEXT.providers.dialog.cancel}
              </Button>
              <Button type="submit" variant="primary" disabled={createCredential.isPending}>
                {TEXT.providers.dialog.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
