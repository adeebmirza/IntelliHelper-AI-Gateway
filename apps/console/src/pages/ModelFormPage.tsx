import { useEffect, useMemo, useRef, useState, type SubmitEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { CheckExchange, CheckResult } from "../components/CheckResult";
import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { illegalCallName, suggestedCallName } from "../lib/callName";
import { capabilityLabel } from "../lib/labels";
import { formatUsdPerMillion, microToUsdInput, usdPerMillionToMicro } from "../lib/price";
import {
  useCheckModelMutation,
  useCreateDeploymentMutation,
  useCredentialsQuery,
  useDeploymentsQuery,
  usePricesQuery,
  useProviderModelsQuery,
  useRoutesQuery,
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
  type Deployment,
  type PriceRow,
  type Route,
} from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { Combobox, MultiCombobox } from "../ui-kit/components/ui/combobox";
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

type DraftPrice = {
  input_micro_usd_per_mtok: number | null;
  output_micro_usd_per_mtok: number | null;
  cache_read_micro_usd_per_mtok: number | null;
  cache_write_micro_usd_per_mtok: number | null;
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

export function ModelFormPage() {
  const { me, orgId } = useSession();
  const navigate = useNavigate();
  const { deploymentId } = useParams();
  const [params] = useSearchParams();
  const providerId = params.get("provider") ?? "";
  const mode: Draft["mode"] = deploymentId ? "edit" : "add";
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [imageAsk, setImageAsk] = useState<ImageAsk | null>(null);
  const [checkingKey, setCheckingKey] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [oneAtATime, setOneAtATime] = useState(false);
  const seeded = useRef(false);

  const canCredentials = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));
  const credentials = queryView(useCredentialsQuery(orgId, canCredentials));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const createDeployment = useCreateDeploymentMutation(orgId);
  const updateDeployment = useUpdateDeploymentMutation(orgId);
  const checkModel = useCheckModelMutation(orgId);
  const canPrice = Boolean(me && orgId && allowsAnyTeam(me, "price.read", orgId));
  const prices = queryView(usePricesQuery(orgId, canPrice));
  const catalog = useProviderModelsQuery(orgId, draft?.credentialId || null, Boolean(draft?.credentialId));
  const modelCredentials = (credentials.data ?? []).filter((credential) => credential.provider !== "search");
  const providers = new Map((credentials.data ?? []).map((credential) => [credential.id, credential]));
  const priceIndex = useMemo(() => latestPriceIndex(prices.data ?? []), [prices.data]);
  const listPath = providerId ? `/models?provider=${encodeURIComponent(providerId)}` : "/models";
  const loading =
    deployments.loading || routes.loading || teams.loading || (canCredentials && credentials.loading) || (canPrice && prices.loading);

  useEffect(() => {
    if (seeded.current || loading) {
      return;
    }
    seeded.current = true;
    if (mode === "add") {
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
      return;
    }
    const deployment = (deployments.data ?? []).find((item) => item.id === deploymentId);
    if (!deployment) {
      return;
    }
    setDraft({
      mode: "edit",
      deploymentId: deployment.id,
      credentialId: deployment.credential_id,
      providerModel: deployment.provider_model,
      alias:
        deployment.alias ??
        (publishedNames(deployment, routes.data ?? []).length === 0
          ? suggestedCallName(deployment.provider_model, providers.get(deployment.credential_id)?.provider)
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
  }, [loading, mode, deploymentId, providerId, providers, projects, deployments.data, routes.data, priceIndex]);

  function leave() {
    navigate(listPath);
  }

  function patchDraft(patch: Partial<Draft>) {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  function finishCheck(key: string, next: CheckReport) {
    setCheckingKey((current) => (current === key ? null : current));
    setReport((current) => (current && current.model !== next.model ? current : next));
  }

  function runProbe(key: string, credentialId: string, model: string, capability: Capability, generate: boolean) {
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

  async function saveMany(draft: Draft, provider: string | undefined, projectId: string) {
    const catalogModels = catalog.data?.models ?? [];
    const chosen = catalogModels.filter((model) => picked.includes(model.id));
    const reserved = new Set<string>();
    for (const deployment of deployments.data ?? []) {
      if (deployment.alias) {
        reserved.add(deployment.alias.trim().toLowerCase());
      }
      reserved.add(deployment.provider_model.trim().toLowerCase());
    }
    for (const route of routes.data ?? []) {
      reserved.add(route.public_model.trim().toLowerCase());
    }
    const failures: string[] = [];
    const failedIds = new Set<string>();
    for (const model of chosen) {
      const alias = suggestedCallName(model.id, provider);
      const key = alias.toLowerCase();
      if (illegalCallName(alias) || reserved.has(key)) {
        failedIds.add(model.id);
        failures.push(TEXT.models.bulk.nameClash(model.id));
        continue;
      }
      reserved.add(key);
      const capability = asCapability(model.capability);
      const price =
        canPrice &&
        (model.input_micro_usd_per_mtok != null ||
          model.output_micro_usd_per_mtok != null ||
          model.cache_read_micro_usd_per_mtok != null)
          ? {
              input_micro_usd_per_mtok: model.input_micro_usd_per_mtok,
              output_micro_usd_per_mtok: model.output_micro_usd_per_mtok,
              cache_read_micro_usd_per_mtok: model.cache_read_micro_usd_per_mtok,
              cache_write_micro_usd_per_mtok: null,
            }
          : null;
      try {
        await createDeployment.mutateAsync({
          credential_id: draft.credentialId,
          provider_model: model.id,
          capability,
          price,
          alias,
          project_id: projectId,
        });
      } catch (err) {
        failedIds.add(model.id);
        failures.push(`${model.id}: ${errorMessage(err)}`);
      }
    }
    if (failures.length > 0) {
      setPicked((current) => current.filter((id) => failedIds.has(id)));
      setFormError(TEXT.models.bulk.failed(failures.join("\n")));
      return;
    }
    leave();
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
    const projectId = draft.projectId || soleProjectId(projects);
    const many =
      draft.mode === "add" &&
      !oneAtATime &&
      provider !== "search" &&
      (catalog.data?.models.length ?? 0) > 0;
    if (many) {
      if (picked.length === 0) {
        return;
      }
      if (!projectId) {
        setFormError(projects.length === 0 ? TEXT.models.noProject : TEXT.models.chooseProject);
        return;
      }
      void saveMany(draft, provider, projectId);
      return;
    }
    const alias = resolvedAlias(draft, provider);
    const deployment = (deployments.data ?? []).find((item) => item.id === draft.deploymentId);
    const publish = shouldPublish(draft, deployment, routes.data ?? [], projectId, provider);
    if (publish && illegalCallName(alias)) {
      setFormError(TEXT.models.needCallName);
      return;
    }
    const taken = publish ? nameTaken(alias, draft.deploymentId, deployments.data ?? [], routes.data ?? []) : null;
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
        { onSuccess: leave, onError: (err) => setFormError(errorMessage(err)) },
      );
      return;
    }
    if (!draft.deploymentId) {
      return;
    }
    updateDeployment.mutate(
      { id: draft.deploymentId, ...body },
      { onSuccess: leave, onError: (err) => setFormError(errorMessage(err)) },
    );
  }

  const saving = createDeployment.isPending || updateDeployment.isPending;
  const providerKind = draft ? providers.get(draft.credentialId)?.provider : undefined;
  const catalogModels = catalog.data?.models ?? [];
  const many =
    draft?.mode === "add" && !oneAtATime && providerKind !== "search" && catalogModels.length > 0;
  const title = mode === "edit" ? TEXT.models.dialog.editTitle : TEXT.models.dialog.addTitle;
  const savedModels = new Set(
    (deployments.data ?? [])
      .filter((deployment) => deployment.credential_id === draft?.credentialId)
      .map((deployment) => deployment.provider_model),
  );

  return (
    <section className="mx-auto flex w-full max-w-2xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <Link className="text-sm text-muted-foreground underline-offset-4 hover:underline" to={listPath}>
          {TEXT.models.backToModels}
        </Link>
        <PageHeader title={title} description={TEXT.models.dialog.description} />
      </div>

      {credentials.error ? <ErrorBanner message={credentials.error} onRetry={credentials.reload} /> : null}
      {deployments.error ? <ErrorBanner message={deployments.error} onRetry={deployments.reload} /> : null}
      {loading ? <Loading /> : null}
      {!loading && mode === "edit" && !draft ? <EmptyState>{TEXT.models.modelMissing}</EmptyState> : null}

      {draft ? (
        <form className="flex flex-col gap-4" onSubmit={save}>
          <Card variant="outline" animated={false} className="overflow-visible">
            <CardHeader>
              <CardTitle>{TEXT.models.dialog.providerSection}</CardTitle>
              <CardDescription>{TEXT.models.dialog.providerSectionHint}</CardDescription>
            </CardHeader>
            <CardContent>
              <Field id="deployment-credential" label={TEXT.models.dialog.providerLabel}>
                <div className="flex items-center gap-2">
                  <ProviderIcon provider={providerKind ?? ""} className="size-5 shrink-0" />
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
                      setPicked([]);
                      patchDraft({
                        credentialId: next,
                        providerModel,
                        alias:
                          draft.mode === "add" && !draft.aliasTouched
                            ? suggestedCallName(providerModel, selected?.provider)
                            : draft.alias,
                        capability: search ? "search.query" : draft.mode === "add" ? "text.chat" : draft.capability,
                        typedModel: false,
                        ...(draft.mode === "add" ? priceDraft(undefined) : {}),
                      });
                    }}
                  />
                </div>
              </Field>
            </CardContent>
          </Card>

          <Card variant="outline" animated={false} className="overflow-visible">
            <CardHeader>
              <CardTitle>{TEXT.models.dialog.modelSection}</CardTitle>
              <CardDescription>{many ? TEXT.models.bulk.hint : TEXT.models.dialog.modelSectionHint}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {many && draft ? (
                <BulkModelList
                  models={catalogModels}
                  picked={picked}
                  saved={savedModels}
                  provider={providerKind}
                  onPicked={setPicked}
                  onOne={() => setOneAtATime(true)}
                />
              ) : null}
              {!many && providerKind === "search" ? (
                <Field id="deployment-model" label={TEXT.models.dialog.engineLabel} hint={TEXT.models.dialog.searchModelHint}>
                  <Input id="deployment-model" value={providers.get(draft.credentialId)?.search_engine ?? draft.providerModel} readOnly />
                </Field>
              ) : !many ? (
                <ModelPicker
                  draft={draft}
                  models={catalog.data?.models ?? []}
                  loading={catalog.isFetching}
                  note={catalog.isError ? errorMessage(catalog.error) : catalog.data?.note ?? null}
                  onPick={(model) =>
                    patchDraft({
                      providerModel: model.id,
                      alias:
                        draft.mode === "add" && !draft.aliasTouched
                          ? suggestedCallName(model.id, providerKind)
                          : draft.alias,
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
                        draft.mode === "add" && !draft.aliasTouched
                          ? suggestedCallName(providerModel, providerKind)
                          : draft.alias,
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
              ) : null}
              {!many && catalogModels.length > 0 && draft.mode === "add" && providerKind !== "search" ? (
                <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setOneAtATime(false)}>
                  {TEXT.models.bulk.backToList}
                </Button>
              ) : null}
              {!many ? (
              <Field id="deployment-capability" label={TEXT.models.dialog.capabilityLabel}>
                <NativeSelect
                  id="deployment-capability"
                  value={providerKind === "search" ? "search.query" : draft.capability}
                  onChange={(event) => patchDraft({ capability: event.target.value as Capability })}
                  disabled={providerKind === "search"}
                >
                  {(providerKind === "search"
                    ? CAPABILITIES.filter((value) => value === "search.query")
                    : CAPABILITIES.filter((value) => value !== "search.query")
                  ).map((value) => (
                    <option key={value} value={value}>
                      {capabilityLabel(value)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              ) : null}
            </CardContent>
          </Card>

          {!many && canPrice ? (
            <Card variant="outline" animated={false}>
              <CardHeader>
                <CardTitle>{TEXT.models.dialog.priceInputLabel}</CardTitle>
                <CardDescription>{TEXT.models.dialog.priceInputHint}</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 sm:grid-cols-3">
                <Field id="price-input" label={TEXT.models.dialog.priceInputLabel}>
                  <Input
                    id="price-input"
                    inputMode="decimal"
                    value={draft.inputUsd}
                    placeholder={TEXT.models.dialog.priceInputPlaceholder}
                    onChange={(event) => patchDraft({ inputUsd: event.target.value })}
                  />
                </Field>
                <Field id="price-output" label={TEXT.models.dialog.priceOutputLabel} hint={TEXT.models.dialog.priceOutputHint}>
                  <Input
                    id="price-output"
                    inputMode="decimal"
                    value={draft.outputUsd}
                    placeholder={TEXT.models.dialog.priceOutputPlaceholder}
                    onChange={(event) => patchDraft({ outputUsd: event.target.value })}
                  />
                </Field>
                <Field id="price-cache" label={TEXT.models.dialog.priceCacheLabel} hint={TEXT.models.dialog.priceCacheHint}>
                  <Input
                    id="price-cache"
                    inputMode="decimal"
                    value={draft.cacheUsd}
                    placeholder={TEXT.models.dialog.priceCachePlaceholder}
                    onChange={(event) => patchDraft({ cacheUsd: event.target.value })}
                  />
                </Field>
              </CardContent>
            </Card>
          ) : null}

          <Card variant="outline" animated={false} className="overflow-visible">
            <CardHeader>
              <CardTitle>{TEXT.models.dialog.callSection}</CardTitle>
              <CardDescription>{TEXT.models.dialog.callSectionHint}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {many ? null : (
              <Field
                id="deployment-alias"
                label={TEXT.models.dialog.yourNameLabel}
                hint={
                  suggestedCallName(draft.providerModel, providerKind) &&
                  suggestedCallName(draft.providerModel, providerKind) !== draft.providerModel.trim()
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
              )}
              {projects.length === 0 ? <p className="text-sm text-muted-foreground">{TEXT.models.noProject}</p> : null}
              {projects.length > 1 ? (
                <Field id="deployment-project" label={TEXT.models.dialog.projectLabel} hint={TEXT.models.dialog.projectHint}>
                  <Combobox
                    id="deployment-project"
                    options={[
                      { value: "", label: TEXT.models.dialog.selectProject },
                      ...projects.map((project) => ({ value: project.id, label: project.name })),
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
                <AliasReplaceNote alias={draft.alias} deploymentId={draft.deploymentId} routes={routes.data ?? []} />
              ) : null}
            </CardContent>
          </Card>

          {formError ? <FormError><span className="whitespace-pre-line">{formError}</span></FormError> : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {providerKind === "search" ? null : (
              <Button
                type="button"
                variant="outline"
                disabled={checkingKey === "draft" || !draft.credentialId || !draft.providerModel.trim()}
                onClick={() => runCheck("draft", draft.credentialId, draft.providerModel, draft.capability)}
              >
                {checkingKey === "draft" ? TEXT.models.checking : TEXT.models.dialog.checkModel}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={leave}>
              {TEXT.models.dialog.cancel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={saving || !draft.credentialId || (many ? picked.length === 0 : !draft.providerModel.trim())}
            >
              {many ? TEXT.models.bulk.saveCount(picked.length) : TEXT.models.dialog.saveModel}
            </Button>
          </div>
        </form>
      ) : null}

      <Dialog open={imageAsk !== null} onOpenChange={(open) => (open ? undefined : setImageAsk(null))}>
        <DialogContent size="sm">
          <DialogHeader className="pr-0 text-center sm:text-center">
            <DialogTitle>{TEXT.models.imageAsk.title}</DialogTitle>
            <DialogDescription>{imageAsk ? TEXT.models.imageAsk.description(imageAsk.model) : null}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-2 sm:justify-center">
            <Button
              type="button"
              variant="outline"
              onClick={() => imageAsk && runProbe(imageAsk.key, imageAsk.credentialId, imageAsk.model, imageAsk.capability, false)}
            >
              {TEXT.models.imageAsk.idOnly}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => imageAsk && runProbe(imageAsk.key, imageAsk.credentialId, imageAsk.model, imageAsk.capability, true)}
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

function AliasReplaceNote({ alias, deploymentId, routes }: { alias: string; deploymentId: string; routes: Route[] }) {
  const names = routes
    .filter(
      (route) =>
        route.targets.some((target) => target.deployment_id === deploymentId) && !sameName(route.public_model, alias),
    )
    .map((route) => route.public_model);
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    return null;
  }
  return <p className="text-sm text-muted-foreground">{TEXT.models.aliasReplace(unique.join(", "))}</p>;
}

function BulkModelList({
  models,
  picked,
  saved,
  provider,
  onPicked,
  onOne,
}: {
  models: CatalogModel[];
  picked: string[];
  saved: Set<string>;
  provider: string | undefined;
  onPicked: (ids: string[]) => void;
  onOne: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <MultiCombobox
        id="bulk-models"
        options={models.map((model) => {
          const taken = saved.has(model.id);
          const callName = suggestedCallName(model.id, provider);
          return {
            value: model.id,
            label: model.label === model.id ? model.id : TEXT.models.modelOptionName(model.label, model.id),
            keywords: [model.id, model.label],
            description: taken
              ? TEXT.models.bulk.alreadyAdded
              : `${callName} · ${capabilityLabel(asCapability(model.capability))}`,
            disabled: taken,
          };
        })}
        values={picked}
        onValuesChange={onPicked}
        placeholder={TEXT.models.bulk.selectModels}
        searchPlaceholder={TEXT.models.bulk.search}
        emptyMessage={TEXT.models.bulk.none}
        clearLabel={TEXT.models.bulk.clearSelection}
        removeLabel={TEXT.models.bulk.removeModel}
      />
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={onOne}>
        {TEXT.models.bulk.oneAtATime}
      </Button>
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
    <Field id="deployment-model" label={TEXT.models.modelPicker.label} hint={note ?? TEXT.models.modelPicker.defaultHint}>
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
            placeholder={loading ? TEXT.models.modelPicker.loadingPlaceholder : TEXT.models.modelPicker.placeholder}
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
  const name = model.label !== model.id ? TEXT.models.modelOptionName(model.label, model.id) : model.id;
  if (model.input_micro_usd_per_mtok == null && model.output_micro_usd_per_mtok == null) {
    return name;
  }
  return TEXT.models.modelOptionWithPrice(
    name,
    formatUsdPerMillion(model.input_micro_usd_per_mtok),
    formatUsdPerMillion(model.output_micro_usd_per_mtok),
  );
}

function ModelCheckResult({ report, onClose }: { report: CheckReport; onClose: () => void }) {
  const answered = !report.pending && report.ok;
  const failed = !report.pending && !report.ok;
  const replyLabel = report.reply?.trim().toLowerCase() === "pong" ? TEXT.models.checkResult.pong : TEXT.models.checkResult.reply;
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
        <CheckExchange sentLabel={TEXT.models.checkResult.pingLabel} sent={report.prompt} replyLabel={replyLabel} reply={report.reply} />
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
      {answered && !report.prompt && !report.image ? <p className="mt-5 text-sm text-muted-foreground">{report.message}</p> : null}
      {failed ? <CheckProblemView report={report} /> : null}
      {report.pending ? <p className="mt-5 text-sm text-muted-foreground">{report.message}</p> : null}
    </CheckResult>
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
      {problem.detail ? <p className="rounded-xl bg-muted/50 px-3 py-2 text-sm text-muted-foreground">{problem.detail}</p> : null}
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
