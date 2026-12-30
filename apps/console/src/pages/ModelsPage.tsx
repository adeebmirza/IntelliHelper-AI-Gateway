import { useMemo, useState, type SubmitEvent } from "react";
import { useSearchParams } from "react-router-dom";

import { CheckExchange, CheckResult } from "../components/CheckResult";
import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { API_ERROR_MESSAGES, TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { illegalCallName, suggestedCallName } from "../lib/callName";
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
  asCapability,
  CAPABILITIES,
  type Capability,
  type CatalogModel,
  type CheckProblem,
  type Credential,
  type Deployment,
  type PriceRow,
  type Route,
} from "../types";
import { Button } from "../ui-kit/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Combobox } from "../ui-kit/components/ui/combobox";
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

type CheckReport = {
  model: string;
  pending: boolean;
  ok: boolean;
  message: string;
  prompt: string | null;
  reply: string | null;
  image: string | null;
  error: CheckProblem | null;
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
  aliasTouched: boolean;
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
    return TEXT.models.nameTaken;
  }
  const otherRoute = routes.find((route) => {
    if (!sameName(route.public_model, name)) {
      return false;
    }
    return !(route.targets.length === 1 && route.targets[0]?.deployment_id === deploymentId);
  });
  if (otherRoute) {
    return TEXT.models.nameTaken;
  }
  return null;
}

function publishedNames(deployment: Deployment, routes: Route[]): string[] {
  const names = routes
    .filter((route) => route.targets.some((target) => target.deployment_id === deployment.id))
    .map((route) => route.public_model);
  return [...new Set(names)];
}

function callLabel(deployment: Deployment, routes: Route[]): string {
  const names = publishedNames(deployment, routes);
  if (names.length > 0) {
    return names.join(", ");
  }
  return deployment.alias ?? TEXT.models.notPublished;
}

function soleProjectId(projects: { id: string }[]): string {
  return projects.length === 1 ? (projects[0]?.id ?? "") : "";
}

function resolvedAlias(draft: Draft, provider: string | undefined): string {
  const typed = draft.alias.trim();
  if (typed) {
    return typed;
  }
  if (draft.aliasTouched) {
    return "";
  }
  if (draft.mode === "add") {
    return suggestedCallName(draft.providerModel, provider);
  }
  return "";
}

function shouldPublish(
  draft: Draft,
  deployment: Deployment | undefined,
  routes: Route[],
  projectId: string,
  provider: string | undefined,
): boolean {
  if (draft.mode === "add" || !deployment) {
    return resolvedAlias(draft, provider) !== "";
  }
  const next = resolvedAlias(draft, provider);
  const owned = ownedProject(deployment, routes);
  if ((deployment.alias ?? "") !== next) {
    return true;
  }
  if (projectId && owned && projectId !== owned) {
    return true;
  }
  return !deployment.alias && publishedNames(deployment, routes).length === 0;
}

function ownedProject(deployment: Deployment, routes: Route[]): string {
  if (!deployment.alias) {
    return "";
  }
  const matches = routes.filter(
    (item) =>
      item.public_model === deployment.alias &&
      item.targets.some((target) => target.deployment_id === deployment.id),
  );
  const sole = matches.find((item) => item.targets.length === 1);
  return (sole ?? matches[0])?.project_id ?? "";
}

function priceKey(provider: string, model: string, capability: string): string {
  return `${provider}\0${model}\0${capability}`;
}

function latestPriceIndex(rows: PriceRow[]): Map<string, PriceRow> {
  const ranked = [...rows].sort((left, right) => right.effective_from.localeCompare(left.effective_from));
  const index = new Map<string, PriceRow>();
  for (const row of ranked) {
    const key = priceKey(row.provider, row.provider_model, row.capability);
    if (!index.has(key)) {
      index.set(key, row);
    }
  }
  return index;
}

function priceLabel(
  deployment: Deployment,
  providers: Map<string, Credential>,
  index: Map<string, PriceRow>,
): string {
  const price = index.get(
    priceKey(
      providers.get(deployment.credential_id)?.provider ?? "",
      deployment.provider_model,
      deployment.capability,
    ),
  );
  if (!price) {
    return TEXT.models.priceUnavailable;
  }
  return TEXT.models.priceSummary(
    formatUsdPerMillion(price.input_micro_usd_per_mtok),
    formatUsdPerMillion(price.output_micro_usd_per_mtok),
  );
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
    return { ok: false, message: TEXT.models.priceError };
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

  const canCredentials = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));
  const credentials = queryView(useCredentialsQuery(orgId, canCredentials));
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
  const modelCredentials = (credentials.data ?? []).filter((credential) => credential.provider !== "search");
  const names = new Map(modelCredentials.map((credential) => [credential.id, credential.name]));
  const providers = new Map((credentials.data ?? []).map((credential) => [credential.id, credential]));
  const priceIndex = useMemo(() => latestPriceIndex(prices.data ?? []), [prices.data]);

  const rows = (deployments.data ?? []).filter((deployment) => {
    const providerName = providers.get(deployment.credential_id)?.provider;
    if (providerName === "search" || deployment.capability === "search.query") {
      return false;
    }
    if (providerId && deployment.credential_id !== providerId) {
      return false;
    }
    const needle = query.trim().toLowerCase();
    return (
      !needle ||
      deployment.provider_model.toLowerCase().includes(needle) ||
      callLabel(deployment, routes.data ?? []).toLowerCase().includes(needle)
    );
  });

  function openAdd() {
    const selected = providers.get(providerId);
    const search = selected?.provider === "search";
    setDraft({
      mode: "add",
      deploymentId: null,
      credentialId: providerId,
      providerModel: search ? (selected?.search_engine ?? "") : "",
      alias: search ? suggestedCallName(selected?.search_engine ?? "") : "",
      aliasTouched: false,
      projectId: soleProjectId(projects),
      capability: search ? "search.query" : "text.chat",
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
      alias:
        deployment.alias ??
        (publishedNames(deployment, routes.data ?? []).length === 0
          ? suggestedCallName(
              deployment.provider_model,
              providers.get(deployment.credential_id)?.provider,
            )
          : ""),
      aliasTouched: false,
      projectId: ownedProject(deployment, routes.data ?? []) || soleProjectId(projects),
      capability: asCapability(deployment.capability),
      typedModel: false,
      ...priceDraft(
        priceIndex.get(
          priceKey(
            providers.get(deployment.credential_id)?.provider ?? "",
            deployment.provider_model,
            deployment.capability,
          ),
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
      message: generate ? TEXT.models.probe.generatingImage : TEXT.models.probe.askingProvider,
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

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || !orgId) {
      return;
    }
    if (!draft.credentialId) {
      setFormError(TEXT.models.emptyNoProvider);
      return;
    }
    setFormError(null);
    const provider = providers.get(draft.credentialId)?.provider;
    const alias = resolvedAlias(draft, provider);
    const projectId = draft.projectId || soleProjectId(projects);
    const deployment = (deployments.data ?? []).find((item) => item.id === draft.deploymentId);
    const publish = shouldPublish(draft, deployment, routes.data ?? [], projectId, provider);
    if (publish && illegalCallName(alias)) {
      setFormError(TEXT.models.needCallName);
      return;
    }
    const taken = publish
      ? nameTaken(alias, draft.deploymentId, deployments.data ?? [], routes.data ?? [])
      : null;
    if (taken) {
      setFormError(taken);
      return;
    }
    if (publish && !projectId) {
      setFormError(projects.length === 0 ? TEXT.models.noProject : TEXT.models.chooseProject);
      return;
    }
    const priced = pricePayload(draft);
    if (!priced.ok) {
      setFormError(priced.message);
      return;
    }
    const selected = providers.get(draft.credentialId);
    const search = selected?.provider === "search";
    const body = {
      provider_model: search ? (selected?.search_engine ?? "") : draft.providerModel.trim(),
      capability: search ? ("search.query" as const) : draft.capability,
      price: priced.price,
      ...(publish ? { alias, project_id: projectId } : {}),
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
      ? TEXT.models.deleteConfirm.withRoutes(used.join(", "))
      : TEXT.models.deleteConfirm.withoutRoutes;
    if (!window.confirm(TEXT.models.deleteConfirm.prompt(deployment.provider_model, routeNote))) {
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
        <PageHeader title={TEXT.models.header.title} description={TEXT.models.header.description} />
        {canWrite ? (
          <Button type="button" variant="primary" onClick={openAdd} disabled={modelCredentials.length === 0}>
            {TEXT.models.addModel}
          </Button>
        ) : null}
      </div>

      {(canCredentials && credentials.loading) || deployments.loading ? <Loading /> : null}
      {canCredentials && credentials.error ? (
        <ErrorBanner message={credentials.error} onRetry={credentials.reload} />
      ) : null}
      {deployments.error ? <ErrorBanner message={deployments.error} onRetry={deployments.reload} /> : null}

      {!deployments.loading &&
      !deployments.error &&
      rows.length === 0 &&
      (!canCredentials || (!credentials.loading && !credentials.error && modelCredentials.length === 0)) ? (
        <EmptyState>
          {canCredentials && modelCredentials.length === 0
            ? TEXT.models.emptyNoProvider
            : TEXT.models.emptyNoModels}
        </EmptyState>
      ) : null}

      {modelCredentials.length > 0 || rows.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          {modelCredentials.length > 0 ? (
          <Field id="model-provider" label={TEXT.models.providerFilterLabel}>
            <div className="flex items-center gap-2">
              <ProviderIcon
                provider={providers.get(providerId)?.provider ?? ""}
                className="size-5 shrink-0"
              />
              <Combobox
                id="model-provider"
                options={[
                  { value: "", label: TEXT.models.allProviders },
                  ...modelCredentials.map((credential) => ({
                    value: credential.id,
                    label: credential.name,
                    keywords: [providers.get(credential.id)?.provider ?? ""],
                  })),
                ]}
                value={providerId}
                placeholder={TEXT.models.allProviders}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.common.noMatch}
                onValueChange={(next) => setParams(next ? { provider: next } : {})}
              />
            </div>
          </Field>
          ) : null}
          <Field id="model-filter" label={TEXT.models.findLabel}>
            <Input
              id="model-filter"
              value={query}
              placeholder={TEXT.models.findPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
            />
          </Field>
        </div>
      ) : null}

      {!deployments.loading && !deployments.error && modelCredentials.length > 0 && rows.length === 0 ? (
        <EmptyState>
          {providerId ? TEXT.models.emptyProvider : TEXT.models.emptyNoModels}
        </EmptyState>
      ) : null}

      {rows.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.models.columns.yourName}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.providerId}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.provider}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.usedFor}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.price}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.status}</TableHead>
              <TableHead scope="col">{TEXT.models.columns.actions}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {rows.map((deployment) => (
                <TableRow key={deployment.id}>
                  <TableCell className="font-medium">
                    <span className="inline-flex items-center gap-2">
                      <ModelLogo name={deployment.provider_model} />
                      {callLabel(deployment, routes.data ?? [])}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-2">
                      <ModelLogo name={deployment.provider_model} />
                      {deployment.provider_model}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-2">
                      <ProviderIcon
                        provider={providers.get(deployment.credential_id)?.provider ?? ""}
                        className="size-4 shrink-0"
                      />
                      {names.get(deployment.credential_id) ?? TEXT.models.unknownProvider}
                    </span>
                  </TableCell>
                  <TableCell>{capabilityLabel(deployment.capability)}</TableCell>
                  <TableCell>{priceLabel(deployment, providers, priceIndex)}</TableCell>
                  <TableCell>{deployment.enabled ? TEXT.models.on : TEXT.models.off}</TableCell>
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
                        {checkingKey === deployment.id ? TEXT.models.checking : TEXT.models.check}
                      </Button>
                      {canWrite ? (
                        <>
                          <Button type="button" size="sm" variant="outline" onClick={() => openEdit(deployment)}>
                            {TEXT.models.edit}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              const used =
                                deployment.enabled &&
                                (routes.data ?? []).some((route) =>
                                  route.targets.some((target) => target.deployment_id === deployment.id),
                                );
                              if (used) {
                                setPageError(API_ERROR_MESSAGES.routes_remain);
                                return;
                              }
                              setEnabled.mutate(
                                { id: deployment.id, enabled: !deployment.enabled },
                                { onError: (err) => setPageError(errorMessage(err)) },
                              );
                            }}
                          >
                            {deployment.enabled ? TEXT.models.turnOff : TEXT.models.turnOn}
                          </Button>
                          <Button type="button" size="sm" variant="destructive" onClick={() => remove(deployment)}>
                            {TEXT.models.delete}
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
            <DialogTitle>
              {draft?.mode === "edit" ? TEXT.models.dialog.editTitle : TEXT.models.dialog.addTitle}
            </DialogTitle>
            <DialogDescription>{TEXT.models.dialog.description}</DialogDescription>
          </DialogHeader>
          {draft ? (
            <form className="mt-4 flex flex-col gap-4" onSubmit={save}>
              <Field id="deployment-credential" label={TEXT.models.dialog.providerLabel}>
                <div className="flex items-center gap-2">
                  <ProviderIcon
                    provider={providers.get(draft.credentialId)?.provider ?? ""}
                    className="size-5 shrink-0"
                  />
                  <Combobox
                    id="deployment-credential"
                    options={[
                      { value: "", label: TEXT.models.dialog.selectProvider },
                      ...modelCredentials.map((credential) => ({
                        value: credential.id,
                        label: credential.name,
                        keywords: [credential.provider],
                      })),
                    ]}
                    value={draft.credentialId}
                    placeholder={TEXT.models.dialog.selectProvider}
                    searchPlaceholder={TEXT.common.search}
                    emptyMessage={TEXT.common.noMatch}
                    disabled={draft.mode === "edit"}
                    onValueChange={(next) => {
                      const selected = providers.get(next);
                      const search = selected?.provider === "search";
                      const providerModel = search
                        ? (selected?.search_engine ?? "")
                        : draft.mode === "add"
                          ? ""
                          : draft.providerModel;
                      patchDraft({
                        credentialId: next,
                        providerModel,
                        alias: draft.mode === "add" && !draft.aliasTouched ? suggestedCallName(providerModel, selected?.provider) : draft.alias,
                        capability: search ? "search.query" : draft.mode === "add" ? "text.chat" : draft.capability,
                        typedModel: false,
                        ...(draft.mode === "add" ? priceDraft(undefined) : {}),
                      });
                    }}
                  />
                </div>
              </Field>
              {providers.get(draft.credentialId)?.provider === "search" ? (
                <Field
                  id="deployment-model"
                  label={TEXT.models.dialog.engineLabel}
                  hint={TEXT.models.dialog.searchModelHint}
                >
                  <Input
                    id="deployment-model"
                    value={providers.get(draft.credentialId)?.search_engine ?? draft.providerModel}
                    readOnly
                  />
                </Field>
              ) : (
                <ModelPicker
                  draft={draft}
                  models={catalog.data?.models ?? []}
                  loading={catalog.isFetching}
                  note={catalog.isError ? errorMessage(catalog.error) : catalog.data?.note ?? null}
                  onPick={(model) =>
                    patchDraft({
                      providerModel: model.id,
                      alias: draft.mode === "add" && !draft.aliasTouched ? suggestedCallName(model.id, providers.get(draft.credentialId)?.provider) : draft.alias,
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
                      alias:
                        draft.mode === "add" && !draft.aliasTouched ? suggestedCallName(providerModel, providers.get(draft.credentialId)?.provider) : draft.alias,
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
              )}
              {canPrice ? (
                <>
                  <Field
                    id="price-input"
                    label={TEXT.models.dialog.priceInputLabel}
                    hint={TEXT.models.dialog.priceInputHint}
                  >
                    <Input
                      id="price-input"
                      inputMode="decimal"
                      value={draft.inputUsd}
                      placeholder={TEXT.models.dialog.priceInputPlaceholder}
                      onChange={(event) => patchDraft({ inputUsd: event.target.value })}
                    />
                  </Field>
                  <Field
                    id="price-output"
                    label={TEXT.models.dialog.priceOutputLabel}
                    hint={TEXT.models.dialog.priceOutputHint}
                  >
                    <Input
                      id="price-output"
                      inputMode="decimal"
                      value={draft.outputUsd}
                      placeholder={TEXT.models.dialog.priceOutputPlaceholder}
                      onChange={(event) => patchDraft({ outputUsd: event.target.value })}
                    />
                  </Field>
                  <Field
                    id="price-cache"
                    label={TEXT.models.dialog.priceCacheLabel}
                    hint={TEXT.models.dialog.priceCacheHint}
                  >
                    <Input
                      id="price-cache"
                      inputMode="decimal"
                      value={draft.cacheUsd}
                      placeholder={TEXT.models.dialog.priceCachePlaceholder}
                      onChange={(event) => patchDraft({ cacheUsd: event.target.value })}
                    />
                  </Field>
                </>
              ) : null}
              <Field
                id="deployment-alias"
                label={TEXT.models.dialog.yourNameLabel}
                hint={
                  suggestedCallName(draft.providerModel, providers.get(draft.credentialId)?.provider) &&
                  suggestedCallName(draft.providerModel, providers.get(draft.credentialId)?.provider) !== draft.providerModel.trim()
                    ? TEXT.models.dialog.yourNameAdjustedHint
                    : TEXT.models.dialog.yourNameHint
                }
              >
                <Input
                  id="deployment-alias"
                  value={draft.alias}
                  placeholder={TEXT.models.dialog.yourNamePlaceholder}
                  onChange={(event) => patchDraft({ alias: event.target.value, aliasTouched: true })}
                />
              </Field>
              {projects.length === 0 ? (
                <p className="text-sm text-muted-foreground">{TEXT.models.noProject}</p>
              ) : null}
              {projects.length > 1 ? (
                <Field
                  id="deployment-project"
                  label={TEXT.models.dialog.projectLabel}
                  hint={TEXT.models.dialog.projectHint}
                >
                  <Combobox
                    id="deployment-project"
                    options={[
                      { value: "", label: TEXT.models.dialog.selectProject },
                      ...projects.map((project) => ({
                        value: project.id,
                        label: project.name,
                      })),
                    ]}
                    value={draft.projectId}
                    placeholder={TEXT.models.dialog.selectProject}
                    searchPlaceholder={TEXT.common.search}
                    emptyMessage={TEXT.common.noMatch}
                    onValueChange={(next) => patchDraft({ projectId: next })}
                  />
                </Field>
              ) : null}
              {draft.alias.trim() && draft.deploymentId ? (
                <AliasReplaceNote
                  alias={draft.alias}
                  deploymentId={draft.deploymentId}
                  routes={routes.data ?? []}
                />
              ) : null}
              <Field id="deployment-capability" label={TEXT.models.dialog.capabilityLabel}>
                <NativeSelect
                  id="deployment-capability"
                  value={providers.get(draft.credentialId)?.provider === "search" ? "search.query" : draft.capability}
                  onChange={(event) => patchDraft({ capability: event.target.value as Capability })}
                  disabled={providers.get(draft.credentialId)?.provider === "search"}
                >
                  {(providers.get(draft.credentialId)?.provider === "search"
                    ? CAPABILITIES.filter((value) => value === "search.query")
                    : CAPABILITIES.filter((value) => value !== "search.query")
                  ).map((value) => (
                    <option key={value} value={value}>
                      {capabilityLabel(value)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              {formError ? <FormError>{formError}</FormError> : null}
              <DialogFooter>
                {providers.get(draft.credentialId)?.provider === "search" ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={checkingKey === "draft" || !draft.credentialId || !draft.providerModel.trim()}
                    onClick={() => runCheck("draft", draft.credentialId, draft.providerModel, draft.capability)}
                  >
                    {checkingKey === "draft" ? TEXT.models.checking : TEXT.models.dialog.checkModel}
                  </Button>
                )}
                <Button type="button" variant="outline" onClick={closeDraft}>
                  {TEXT.models.dialog.cancel}
                </Button>
                <Button type="submit" variant="primary" disabled={saving || !draft.credentialId || !draft.providerModel.trim()}>
                  {TEXT.models.dialog.saveModel}
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={imageAsk !== null} onOpenChange={(open) => (open ? undefined : setImageAsk(null))}>
        <DialogContent size="sm">
          <DialogHeader className="pr-0 text-center sm:text-center">
            <DialogTitle>{TEXT.models.imageAsk.title}</DialogTitle>
            <DialogDescription>
              {imageAsk ? TEXT.models.imageAsk.description(imageAsk.model) : null}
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
              {TEXT.models.imageAsk.idOnly}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() =>
                imageAsk &&
                runProbe(imageAsk.key, imageAsk.credentialId, imageAsk.model, imageAsk.capability, true)
              }
            >
              {TEXT.models.imageAsk.generate}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={report !== null} onOpenChange={(open) => (open ? undefined : setReport(null))}>
        <DialogContent size={report?.image ? "default" : "sm"}>
          {report ? <ModelCheckResult report={report} onClose={() => setReport(null)} /> : null}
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
  return <p className="text-sm text-muted-foreground">{TEXT.models.aliasReplace(unique.join(", "))}</p>;
}

function ModelCheckResult({ report, onClose }: { report: CheckReport; onClose: () => void }) {
  const answered = !report.pending && report.ok;
  const failed = !report.pending && !report.ok;
  const replyLabel =
    report.reply?.trim().toLowerCase() === "pong"
      ? TEXT.models.checkResult.pong
      : TEXT.models.checkResult.reply;
  const title = report.pending
    ? report.message === TEXT.models.probe.generatingImage
      ? TEXT.models.checkResult.generatingImageTitle
      : TEXT.models.checkResult.checkingModelTitle
    : answered
      ? report.image
        ? TEXT.models.checkResult.imageGeneratedTitle
        : TEXT.models.checkResult.modelAnsweredTitle
      : TEXT.models.checkResult.modelFailedTitle;
  return (
    <CheckResult
      pending={report.pending}
      ok={report.ok}
      title={title}
      subject={report.model}
      closeLabel={TEXT.models.checkResult.close}
      onClose={onClose}
    >
      {answered && report.prompt && report.reply && !report.image ? (
        <CheckExchange
          sentLabel={TEXT.models.checkResult.pingLabel}
          sent={report.prompt}
          replyLabel={replyLabel}
          reply={report.reply}
        />
      ) : null}
      {answered && report.image ? (
        <div className="mt-5 w-full">
          {report.prompt ? <p className="mb-3 text-left text-sm text-muted-foreground">{report.prompt}</p> : null}
          <img
            src={report.image}
            alt={TEXT.models.checkResult.imageAlt(report.model)}
            className="max-h-72 w-full rounded-xl border border-border object-contain"
          />
        </div>
      ) : null}
      {answered && !report.prompt && !report.image ? (
        <p className="mt-5 text-sm text-muted-foreground">{report.message}</p>
      ) : null}
      {failed ? <CheckProblemView report={report} /> : null}
      {report.pending ? <p className="mt-5 text-sm text-muted-foreground">{report.message}</p> : null}
    </CheckResult>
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
      label={TEXT.models.modelPicker.label}
      hint={note ?? TEXT.models.modelPicker.defaultHint}
    >
      {useMenu ? (
        <Combobox
          id="deployment-model"
          options={[
            ...models.map((model) => ({
              value: model.id,
              label: modelOption(model),
              keywords: [model.id, model.label],
            })),
            { value: "__typed__", label: TEXT.models.modelPicker.typeAnId },
          ]}
          value={draft.providerModel}
          placeholder={TEXT.models.modelPicker.selectModel}
          searchPlaceholder={TEXT.models.modelPicker.searchModels}
          emptyMessage={TEXT.models.modelPicker.noMatch}
          onValueChange={(next) => {
            if (next === "__typed__") {
              onType();
              return;
            }
            const model = models.find((item) => item.id === next);
            if (model) {
              onPick(model);
            }
          }}
        />
      ) : (
        <div className="flex flex-col gap-2">
          <Input
            id="deployment-model"
            value={draft.providerModel}
            placeholder={
              loading ? TEXT.models.modelPicker.loadingPlaceholder : TEXT.models.modelPicker.placeholder
            }
            onChange={(event) => onModelChange(event.target.value)}
            required
          />
          {models.length > 0 ? (
            <Button type="button" variant="outline" size="sm" onClick={onBrowse}>
              {TEXT.models.modelPicker.chooseFromList}
            </Button>
          ) : null}
        </div>
      )}
    </Field>
  );
}

function modelOption(model: CatalogModel): string {
  const name =
    model.label !== model.id ? TEXT.models.modelOptionName(model.label, model.id) : model.id;
  if (model.input_micro_usd_per_mtok == null && model.output_micro_usd_per_mtok == null) {
    return name;
  }
  return TEXT.models.modelOptionWithPrice(
    name,
    formatUsdPerMillion(model.input_micro_usd_per_mtok),
    formatUsdPerMillion(model.output_micro_usd_per_mtok),
  );
}

function CheckProblemView({ report }: { report: CheckReport }) {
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
          {problem.code ? TEXT.models.errorCodePrefix(problem.code) : ""}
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
