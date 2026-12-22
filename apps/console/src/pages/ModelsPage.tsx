import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { errorMessage } from "../lib/api/errors";
import { capabilityLabel } from "../lib/labels";
import { formatUsdPerMillion, microToUsdInput, usdPerMillionToMicro } from "../lib/price";
import {
  useCheckModelMutation,
  useCreateDeploymentMutation,
  useCredentialsQuery,
  useDeleteDeploymentMutation,
  useDeploymentsQuery,
  usePricesQuery,
  useProviderModelsQuery,
  useRoutesQuery,
  useSetDeploymentEnabledMutation,
  useTeamsWithProjectsQuery,
  useUpdateDeploymentMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import {
  CAPABILITIES,
  type Capability,
  type CatalogModel,
  type Credential,
  type Deployment,
  type PriceRow,
  type Route,
} from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { CheckIcon, CloseIcon } from "../ui-kit/components/ui/icons";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";

type CheckLink = { href: string; label: string };

type CheckError = {
  code: number | null;
  status: string | null;
  summary: string;
  detail: string | null;
  links: CheckLink[];
};

type CheckReport = {
  model: string;
  pending: boolean;
  ok: boolean;
  message: string;
  prompt: string | null;
  reply: string | null;
  image: string | null;
  error: CheckError | null;
};

type ImageAsk = {
  key: string;
  credentialId: string;
  model: string;
  capability: Capability;
};

type Draft = {
  mode: "add" | "edit";
  deploymentId: string | null;
  credentialId: string;
  providerModel: string;
  alias: string;
  projectId: string;
  capability: Capability;
  inputUsd: string;
  outputUsd: string;
  cacheUsd: string;
  typedModel: boolean;
};

function sameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function nameTaken(alias: string, deploymentId: string | null, deployments: Deployment[], routes: Route[]): string | null {
  const name = alias.trim();
  if (!name) {
    return null;
  }
  const otherModel = deployments.find(
    (deployment) =>
      deployment.id !== deploymentId &&
      (sameName(deployment.alias ?? "", name) || sameName(deployment.provider_model, name)),
  );
  if (otherModel) {
    return "That name is already used by another model.";
  }
  const otherRoute = routes.find((route) => {
    if (!sameName(route.public_model, name)) {
      return false;
    }
    return !(route.targets.length === 1 && route.targets[0]?.deployment_id === deploymentId);
  });
  if (otherRoute) {
    return "That name is already used by another model.";
  }
  return null;
}

function ownedProject(deployment: Deployment, routes: Route[]): string {
  if (!deployment.alias) {
    return "";
  }
  const route = routes.find(
    (item) =>
      item.public_model === deployment.alias &&
      item.targets.length === 1 &&
      item.targets[0]?.deployment_id === deployment.id,
  );
  return route?.project_id ?? "";
}

function priceLabel(
  deployment: Deployment,
  providers: Map<string, Credential>,
  rows: PriceRow[],
): string {
  const price = latestPrice(
    rows,
    providers.get(deployment.credential_id)?.provider ?? "",
    deployment.provider_model,
    deployment.capability,
  );
  if (!price) {
    return "—";
  }
  return `${formatUsdPerMillion(price.input_micro_usd_per_mtok)} in / ${formatUsdPerMillion(price.output_micro_usd_per_mtok)} out`;
}

function asCapability(value: string): Capability {
  return (CAPABILITIES as readonly string[]).includes(value) ? (value as Capability) : "text.chat";
}

function latestPrice(rows: PriceRow[], provider: string, model: string, capability: string): PriceRow | undefined {
  return rows
    .filter((row) => row.provider === provider && row.provider_model === model && row.capability === capability)
    .sort((left, right) => right.effective_from.localeCompare(left.effective_from))[0];
}

function priceDraft(row: PriceRow | undefined) {
  return {
    inputUsd: microToUsdInput(row?.input_micro_usd_per_mtok ?? null),
    outputUsd: microToUsdInput(row?.output_micro_usd_per_mtok ?? null),
    cacheUsd: microToUsdInput(row?.cache_read_micro_usd_per_mtok ?? null),
  };
}

function pricePayload(draft: Draft): { ok: true; price: DraftPrice | null } | { ok: false; message: string } {
  const input = usdPerMillionToMicro(draft.inputUsd);
  const output = usdPerMillionToMicro(draft.outputUsd);
  const cache = usdPerMillionToMicro(draft.cacheUsd);
  if (input === "invalid" || output === "invalid" || cache === "invalid") {
    return { ok: false, message: "Enter the price as USD per million tokens, with up to 6 decimal places." };
  }
  if (input == null && output == null && cache == null) {
    return { ok: true, price: null };
  }
  return {
    ok: true,
    price: {
      input_micro_usd_per_mtok: input,
      output_micro_usd_per_mtok: output,
      cache_read_micro_usd_per_mtok: cache,
      cache_write_micro_usd_per_mtok: null,
    },
  };
}

type DraftPrice = {
  input_micro_usd_per_mtok: number | null;
  output_micro_usd_per_mtok: number | null;
  cache_read_micro_usd_per_mtok: number | null;
  cache_write_micro_usd_per_mtok: number | null;
};

export function ModelsPage() {
  const { me, orgId } = useSession();
  const [params, setParams] = useSearchParams();
  const providerId = params.get("provider") ?? "";
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [imageAsk, setImageAsk] = useState<ImageAsk | null>(null);
  const [checkingKey, setCheckingKey] = useState<string | null>(null);

  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const createDeployment = useCreateDeploymentMutation(orgId);
  const updateDeployment = useUpdateDeploymentMutation(orgId);
  const deleteDeployment = useDeleteDeploymentMutation(orgId);
  const setEnabled = useSetDeploymentEnabledMutation(orgId);
  const checkModel = useCheckModelMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "deployment.write", orgId));
  const canPrice = Boolean(me && orgId && allowsAnyTeam(me, "price.read", orgId));
  const prices = queryView(usePricesQuery(orgId, canPrice));
  const catalog = useProviderModelsQuery(orgId, draft?.credentialId || null, draft !== null);
  const names = new Map((credentials.data ?? []).map((credential) => [credential.id, credential.name]));
  const providers = new Map((credentials.data ?? []).map((credential) => [credential.id, credential]));

  const rows = (deployments.data ?? []).filter((deployment) => {
    if (providerId && deployment.credential_id !== providerId) {
      return false;
    }
    const needle = query.trim().toLowerCase();
    return (
      !needle ||
      deployment.provider_model.toLowerCase().includes(needle) ||
      (deployment.alias ?? "").toLowerCase().includes(needle)
    );
  });

  function openAdd() {
    setDraft({
      mode: "add",
      deploymentId: null,
      credentialId: providerId,
      providerModel: "",
      alias: "",
      projectId: projects.length === 1 ? projects[0].id : "",
      capability: "text.chat",
      typedModel: false,
      ...priceDraft(undefined),
    });
    setFormError(null);
  }

  function openEdit(deployment: Deployment) {
    setDraft({
      mode: "edit",
      deploymentId: deployment.id,
      credentialId: deployment.credential_id,
      providerModel: deployment.provider_model,
      alias: deployment.alias ?? "",
      projectId: ownedProject(deployment, routes.data ?? []) || (projects.length === 1 ? projects[0].id : ""),
      capability: asCapability(deployment.capability),
      typedModel: false,
      ...priceDraft(
        latestPrice(
          prices.data ?? [],
          providers.get(deployment.credential_id)?.provider ?? "",
          deployment.provider_model,
          deployment.capability,
        ),
      ),
    });
    setFormError(null);
  }

  function closeDraft() {
    setDraft(null);
    setFormError(null);
  }

  function patchDraft(patch: Partial<Draft>) {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  function finishCheck(key: string, next: CheckReport) {
    setCheckingKey((current) => (current === key ? null : current));
    setReport((current) => {
      if (current && current.model !== next.model) {
        return current;
      }
      return next;
    });
  }

  function runCheck(key: string, credentialId: string, providerModel: string, capability: Capability) {
    const model = providerModel.trim();
    if (!credentialId || !model) {
      return;
    }
    if (capability === "image.generate") {
      setImageAsk({ key, credentialId, model, capability });
      return;
    }
    runProbe(key, credentialId, model, capability, false);
  }

  function runProbe(
    key: string,
    credentialId: string,
    model: string,
    capability: Capability,
    generate: boolean,
  ) {
    setImageAsk(null);
    setCheckingKey(key);
    setReport({
      model,
      pending: true,
      ok: false,
      message: generate ? "Generating a test image…" : "Asking the provider…",
      prompt: null,
      reply: null,
      image: null,
      error: null,
    });
    checkModel.mutate(
      { credentialId, provider_model: model, capability, generate },
      {
        onSuccess: (result) =>
          finishCheck(key, {
            model,
            pending: false,
            ok: result.ok,
            message: result.message,
            prompt: result.prompt,
            reply: result.reply,
            image: result.image,
            error: result.error,
          }),
        onError: (err) =>
          finishCheck(key, {
            model,
            pending: false,
            ok: false,
            message: errorMessage(err),
            prompt: null,
            reply: null,
            image: null,
            error: null,
          }),
      },
    );
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || !orgId) {
      return;
    }
    setFormError(null);
    const alias = draft.alias.trim();
    const taken = nameTaken(alias, draft.deploymentId, deployments.data ?? [], routes.data ?? []);
    if (taken) {
      setFormError(taken);
      return;
    }
    const projectId = draft.projectId || (projects.length === 1 ? projects[0].id : "");
    if (alias && !projectId) {
      setFormError("Choose the project that should answer this name.");
      return;
    }
    const priced = pricePayload(draft);
    if (!priced.ok) {
      setFormError(priced.message);
      return;
    }
    const body = {
      provider_model: draft.providerModel.trim(),
      capability: draft.capability,
      alias,
      project_id: alias ? projectId : null,
      price: priced.price,
    };
    if (draft.mode === "add") {
      createDeployment.mutate(
        { credential_id: draft.credentialId, ...body },
        {
          onSuccess: () => closeDraft(),
          onError: (err) => setFormError(errorMessage(err)),
        },
      );
      return;
    }
    if (!draft.deploymentId) {
      return;
    }
    updateDeployment.mutate(
      { id: draft.deploymentId, ...body },
      {
        onSuccess: () => closeDraft(),
        onError: (err) => setFormError(errorMessage(err)),
      },
    );
  }

  function remove(deployment: Deployment) {
    const used = (routes.data ?? [])
      .filter((route) => route.targets.some((target) => target.deployment_id === deployment.id))
      .map((route) => route.public_model);
    const routeNote = used.length
      ? ` Routes that use it (${used.join(", ")}) lose this model. A route with no other model is removed.`
      : " Routes that use only this model are removed.";
    if (!window.confirm(`Delete “${deployment.provider_model}”?${routeNote}`)) {
      return;
    }
    deleteDeployment.mutate(
      { id: deployment.id, cascade: true },
      { onError: (err) => setPageError(errorMessage(err)) },
    );
  }

  const saving = createDeployment.isPending || updateDeployment.isPending;

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader
          title="Models"
          description="The provider id is what the provider expects. Your name is what an app sends. That name belongs to this model only."
        />
        {canWrite ? (
          <Button type="button" variant="primary" onClick={openAdd} disabled={(credentials.data?.length ?? 0) === 0}>
            Add model
          </Button>
        ) : null}
      </div>

      {credentials.loading || deployments.loading ? <Loading /> : null}
      {credentials.error ? <ErrorBanner message={credentials.error} onRetry={credentials.reload} /> : null}
      {deployments.error ? <ErrorBanner message={deployments.error} onRetry={deployments.reload} /> : null}

      {!credentials.loading && !credentials.error && credentials.data?.length === 0 ? (
        <EmptyState>Add a provider before you add models.</EmptyState>
      ) : null}

      {(credentials.data?.length ?? 0) > 0 ? (
        <div className="flex flex-wrap gap-4">
          <Field id="model-provider" label="Provider">
            <div className="flex items-center gap-2">
              <ProviderIcon
                provider={providers.get(providerId)?.provider ?? ""}
                className="size-5 shrink-0"
              />
              <NativeSelect
                id="model-provider"
                value={providerId}
                onChange={(event) => {
                  const next = event.target.value;
                  setParams(next ? { provider: next } : {});
                }}
              >
                <option value="">All providers</option>
                {(credentials.data ?? []).map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </Field>
          <Field id="model-filter" label="Find a model">
            <Input
              id="model-filter"
              value={query}
              placeholder="Filter by your name or provider id"
              onChange={(event) => setQuery(event.target.value)}
            />
          </Field>
        </div>
      ) : null}

      {!deployments.loading && !deployments.error && (credentials.data?.length ?? 0) > 0 && rows.length === 0 ? (
        <EmptyState>
          {providerId ? "This provider has no models yet." : "No models yet. Add the upstream ids this provider can serve."}
        </EmptyState>
      ) : null}

      {rows.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Your name</TableHead>
              <TableHead scope="col">Provider id</TableHead>
              <TableHead scope="col">Provider</TableHead>
              <TableHead scope="col">Used for</TableHead>
              <TableHead scope="col">Price / 1M</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {rows.map((deployment) => (
                <TableRow key={deployment.id}>
                  <TableCell className="font-medium">{deployment.alias ?? "—"}</TableCell>
                  <TableCell>{deployment.provider_model}</TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-2">
                      <ProviderIcon
                        provider={providers.get(deployment.credential_id)?.provider ?? ""}
                        className="size-4 shrink-0"
                      />
                      {names.get(deployment.credential_id) ?? "Unknown provider"}
                    </span>
                  </TableCell>
                  <TableCell>{capabilityLabel(deployment.capability)}</TableCell>
                  <TableCell>{priceLabel(deployment, providers, prices.data ?? [])}</TableCell>
                  <TableCell>{deployment.enabled ? "On" : "Off"}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={checkingKey === deployment.id}
                        onClick={() =>
                          runCheck(
                            deployment.id,
                            deployment.credential_id,
                            deployment.provider_model,
                            asCapability(deployment.capability),
                          )
                        }
                      >
                        {checkingKey === deployment.id ? "Checking" : "Check"}
                      </Button>
                      {canWrite ? (
                        <>
                          <Button type="button" size="sm" variant="outline" onClick={() => openEdit(deployment)}>
                            Edit
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setEnabled.mutate(
                                { id: deployment.id, enabled: !deployment.enabled },
                                { onError: (err) => setPageError(errorMessage(err)) },
                              )
                            }
                          >
                            {deployment.enabled ? "Turn off" : "Turn on"}
                          </Button>
                          <Button type="button" size="sm" variant="destructive" onClick={() => remove(deployment)}>
                            Delete
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      {pageError ? <FormError>{pageError}</FormError> : null}

      <Dialog open={draft !== null} onOpenChange={(open) => (open ? undefined : closeDraft())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{draft?.mode === "edit" ? "Edit model" : "Add a model"}</DialogTitle>
            <DialogDescription>
              The provider id is the upstream model. Your name is optional, and an app sends that instead. No other model can use it.
            </DialogDescription>
          </DialogHeader>
          {draft ? (
            <form className="mt-4 flex flex-col gap-4" onSubmit={save}>
              <Field id="deployment-credential" label="Provider">
                <div className="flex items-center gap-2">
                  <ProviderIcon
                    provider={providers.get(draft.credentialId)?.provider ?? ""}
                    className="size-5 shrink-0"
                  />
                  <NativeSelect
                    id="deployment-credential"
                    value={draft.credentialId}
                    onChange={(event) =>
                      patchDraft({
                        credentialId: event.target.value,
                        providerModel: draft.mode === "add" ? "" : draft.providerModel,
                        typedModel: false,
                        ...(draft.mode === "add" ? priceDraft(undefined) : {}),
                      })
                    }
                    required
                    disabled={draft.mode === "edit"}
                  >
                    <option value="">Select a provider</option>
                    {(credentials.data ?? []).map((credential) => (
                      <option key={credential.id} value={credential.id}>
                        {credential.name}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              </Field>
              <ModelPicker
                draft={draft}
                models={catalog.data?.models ?? []}
                loading={catalog.isFetching}
                note={catalog.isError ? errorMessage(catalog.error) : catalog.data?.note ?? null}
                onPick={(model) =>
                  patchDraft({
                    providerModel: model.id,
                    capability: asCapability(model.capability),
                    typedModel: false,
                    inputUsd: microToUsdInput(model.input_micro_usd_per_mtok),
                    outputUsd: microToUsdInput(model.output_micro_usd_per_mtok),
                    cacheUsd: microToUsdInput(model.cache_read_micro_usd_per_mtok),
                  })
                }
                onType={() => patchDraft({ typedModel: true })}
                onBrowse={() => patchDraft({ typedModel: false, providerModel: "" })}
                onModelChange={(providerModel) => {
                  const quote = catalog.data?.prices?.[providerModel];
                  patchDraft({
                    providerModel,
                    ...(quote
                      ? {
                          inputUsd: microToUsdInput(quote.input_micro_usd_per_mtok),
                          outputUsd: microToUsdInput(quote.output_micro_usd_per_mtok),
                          cacheUsd: microToUsdInput(quote.cache_read_micro_usd_per_mtok),
                        }
                      : {}),
                  });
                }}
              />
              {canPrice ? (
                <>
                  <Field
                    id="price-input"
                    label="Input price"
                    hint="USD per million tokens. Filled from LiteLLM's public price list when it knows this model. This is temporary. Leave all three blank to save no price."
                  >
                    <Input
                      id="price-input"
                      inputMode="decimal"
                      value={draft.inputUsd}
                      placeholder="0.15"
                      onChange={(event) => patchDraft({ inputUsd: event.target.value })}
                    />
                  </Field>
                  <Field id="price-output" label="Output price" hint="USD per million tokens.">
                    <Input
                      id="price-output"
                      inputMode="decimal"
                      value={draft.outputUsd}
                      placeholder="0.60"
                      onChange={(event) => patchDraft({ outputUsd: event.target.value })}
                    />
                  </Field>
                  <Field id="price-cache" label="Cached input price" hint="Leave blank when the provider has no cached-input rate.">
                    <Input
                      id="price-cache"
                      inputMode="decimal"
                      value={draft.cacheUsd}
                      placeholder="0.075"
                      onChange={(event) => patchDraft({ cacheUsd: event.target.value })}
                    />
                  </Field>
                </>
              ) : null}
              <Field
                id="deployment-alias"
                label="Your name"
                hint="Apps send this in the model field. For example, Adeeb model. Leave it blank to keep using the provider id."
              >
                <Input
                  id="deployment-alias"
                  value={draft.alias}
                  placeholder="Adeeb model"
                  onChange={(event) => patchDraft({ alias: event.target.value })}
                />
              </Field>
              {draft.alias.trim() ? (
                <Field id="deployment-project" label="Project" hint="Calls in this project use your name, and it still points at this model only.">
                  <NativeSelect
                    id="deployment-project"
                    value={draft.projectId || (projects.length === 1 ? projects[0].id : "")}
                    onChange={(event) => patchDraft({ projectId: event.target.value })}
                    required
                  >
                    <option value="">Select a project</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
              ) : null}
              {draft.alias.trim() && draft.deploymentId ? (
                <AliasReplaceNote
                  alias={draft.alias}
                  deploymentId={draft.deploymentId}
                  routes={routes.data ?? []}
                />
              ) : null}
              <Field id="deployment-capability" label="Used for">
                <NativeSelect
                  id="deployment-capability"
                  value={draft.capability}
                  onChange={(event) => patchDraft({ capability: event.target.value as Capability })}
                >
                  {CAPABILITIES.map((value) => (
                    <option key={value} value={value}>
                      {capabilityLabel(value)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              {formError ? <FormError>{formError}</FormError> : null}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={checkingKey === "draft" || !draft.credentialId || !draft.providerModel.trim()}
                  onClick={() => runCheck("draft", draft.credentialId, draft.providerModel, draft.capability)}
                >
                  {checkingKey === "draft" ? "Checking" : "Check model"}
                </Button>
                <Button type="button" variant="outline" onClick={closeDraft}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" disabled={saving || !draft.credentialId || !draft.providerModel.trim()}>
                  Save model
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={imageAsk !== null} onOpenChange={(open) => (open ? undefined : setImageAsk(null))}>
        <DialogContent size="sm">
          <DialogHeader className="pr-0 text-center sm:text-center">
            <DialogTitle>Generate a test image?</DialogTitle>
            <DialogDescription>
              {imageAsk?.model} can draw one picture for this check. That uses the provider quota.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-2 sm:justify-center">
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                imageAsk &&
                runProbe(imageAsk.key, imageAsk.credentialId, imageAsk.model, imageAsk.capability, false)
              }
            >
              Check the id only
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() =>
                imageAsk &&
                runProbe(imageAsk.key, imageAsk.credentialId, imageAsk.model, imageAsk.capability, true)
              }
            >
              Generate image
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={report !== null} onOpenChange={(open) => (open ? undefined : setReport(null))}>
        <DialogContent size={report?.image ? "default" : "sm"}>
          {report ? <CheckResult report={report} onClose={() => setReport(null)} /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function AliasReplaceNote({
  alias,
  deploymentId,
  routes,
}: {
  alias: string;
  deploymentId: string;
  routes: Route[];
}) {
  const names = routes
    .filter(
      (route) =>
        route.targets.some((target) => target.deployment_id === deploymentId) &&
        !sameName(route.public_model, alias),
    )
    .map((route) => route.public_model);
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    return null;
  }
  return (
    <p className="text-sm text-muted-foreground">
      Saving removes the other name {unique.join(", ")} from this model, so an app cannot call it both ways.
    </p>
  );
}

function CheckResult({ report, onClose }: { report: CheckReport; onClose: () => void }) {
  const answered = !report.pending && report.ok;
  const failed = !report.pending && !report.ok;
  const replyLabel = report.reply?.trim().toLowerCase() === "pong" ? "Pong" : "Reply";
  return (
    <div className="flex flex-col items-center pt-2 text-center">
      <span
        className={`flex size-14 items-center justify-center rounded-full ${
          answered ? "bg-emerald-500/15 text-emerald-600" : failed ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"
        }`}
      >
        {answered ? <CheckIcon className="size-7" strokeWidth={2.5} /> : null}
        {failed ? <CloseIcon className="size-7" /> : null}
        {report.pending ? <span className="text-sm font-semibold">…</span> : null}
      </span>
      <DialogHeader className="mt-4 items-center pr-0 text-center sm:text-center">
        <DialogTitle>
          {report.pending
            ? report.message.startsWith("Generating")
              ? "Generating image"
              : "Checking model"
            : answered
              ? report.image
                ? "Image generated"
                : "Model answered"
              : "Model did not answer"}
        </DialogTitle>
        <DialogDescription>{report.model}</DialogDescription>
      </DialogHeader>
      {answered && report.prompt && report.reply && !report.image ? (
        <dl className="mt-5 w-full overflow-hidden rounded-xl border border-border text-left text-sm">
          <div className="border-b border-border px-4 py-3">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Ping</dt>
            <dd className="mt-1">{report.prompt}</dd>
          </div>
          <div className="bg-emerald-500/10 px-4 py-3">
            <dt className="text-xs font-medium uppercase tracking-wide text-emerald-700">{replyLabel}</dt>
            <dd className="mt-1 text-lg font-semibold text-foreground">{report.reply}</dd>
          </div>
        </dl>
      ) : null}
      {answered && report.image ? (
        <div className="mt-5 w-full">
          {report.prompt ? <p className="mb-3 text-left text-sm text-muted-foreground">{report.prompt}</p> : null}
          <img
            src={report.image}
            alt={`Test image from ${report.model}`}
            className="max-h-72 w-full rounded-xl border border-border object-contain"
          />
        </div>
      ) : null}
      {answered && !report.prompt && !report.image ? (
        <p className="mt-5 text-sm text-muted-foreground">{report.message}</p>
      ) : null}
      {failed ? <CheckProblem report={report} /> : null}
      {report.pending ? <p className="mt-5 text-sm text-muted-foreground">{report.message}</p> : null}
      <DialogFooter className="mt-5 w-full sm:justify-center">
        <Button type="button" variant="outline" className="w-full" onClick={onClose} disabled={report.pending}>
          Close
        </Button>
      </DialogFooter>
    </div>
  );
}

function ModelPicker({
  draft,
  models,
  loading,
  note,
  onPick,
  onType,
  onBrowse,
  onModelChange,
}: {
  draft: Draft;
  models: CatalogModel[];
  loading: boolean;
  note: string | null;
  onPick: (model: CatalogModel) => void;
  onType: () => void;
  onBrowse: () => void;
  onModelChange: (value: string) => void;
}) {
  const known = models.some((model) => model.id === draft.providerModel);
  const useMenu = models.length > 0 && !draft.typedModel && (draft.providerModel === "" || known);
  return (
    <Field
      id="deployment-model"
      label="Model"
      hint={note ?? "The id the provider documents, such as gemini-3.1-flash-lite."}
    >
      {useMenu ? (
        <NativeSelect
          id="deployment-model"
          value={draft.providerModel}
          required
          onChange={(event) => {
            if (event.target.value === "__typed__") {
              onType();
              return;
            }
            const model = models.find((item) => item.id === event.target.value);
            if (model) {
              onPick(model);
            }
          }}
        >
          <option value="">Select a model</option>
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {modelOption(model)}
            </option>
          ))}
          <option value="__typed__">Type an id</option>
        </NativeSelect>
      ) : (
        <div className="flex flex-col gap-2">
          <Input
            id="deployment-model"
            value={draft.providerModel}
            placeholder={loading ? "Loading models…" : "Provider model id"}
            onChange={(event) => onModelChange(event.target.value)}
            required
          />
          {models.length > 0 ? (
            <Button type="button" variant="outline" size="sm" onClick={onBrowse}>
              Choose from the list
            </Button>
          ) : null}
        </div>
      )}
    </Field>
  );
}

function modelOption(model: CatalogModel): string {
  const name = model.label !== model.id ? `${model.label} (${model.id})` : model.id;
  if (model.input_micro_usd_per_mtok == null && model.output_micro_usd_per_mtok == null) {
    return name;
  }
  return `${name} — ${formatUsdPerMillion(model.input_micro_usd_per_mtok)} in / ${formatUsdPerMillion(model.output_micro_usd_per_mtok)} out`;
}

function CheckProblem({ report }: { report: CheckReport }) {
  const problem = report.error;
  if (!problem) {
    return (
      <p className="mt-5 w-full rounded-xl border border-border bg-muted/40 px-4 py-3 text-left text-sm break-words">
        {report.message}
      </p>
    );
  }
  const links = problem.links.filter((link) => link.href.startsWith("https://"));
  return (
    <div className="mt-5 w-full space-y-3 text-left">
      {problem.status ? (
        <p className="text-xs font-semibold uppercase tracking-wide text-destructive">
          {problem.code ? `${problem.code} · ` : ""}
          {problem.status}
        </p>
      ) : null}
      <p className="text-sm">{problem.summary}</p>
      {problem.detail ? (
        <p className="rounded-xl bg-muted/50 px-3 py-2 text-sm text-muted-foreground">{problem.detail}</p>
      ) : null}
      {links.length > 0 ? (
        <ul className="flex flex-col gap-1 text-sm">
          {links.map((link) => (
            <li key={link.href}>
              <a className="text-primary underline" href={link.href} target="_blank" rel="noreferrer">
                {link.label}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
