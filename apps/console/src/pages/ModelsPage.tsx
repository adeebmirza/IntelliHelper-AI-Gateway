import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import { CheckExchange, CheckResult } from "../components/CheckResult";
import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { ProviderIcon } from "../components/ProviderIcon";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { API_ERROR_MESSAGES, TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { capabilityLabel } from "../lib/labels";
import { formatUsdPerMillion } from "../lib/price";
import {
  useCheckModelMutation,
  useCredentialsQuery,
  useDeleteDeploymentMutation,
  useDeploymentsQuery,
  usePricesQuery,
  useRoutesQuery,
  useSetDeploymentEnabledMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import {
  asCapability,
  type Capability,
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

export function ModelsPage() {
  const { me, orgId } = useSession();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const providerId = params.get("provider") ?? "";
  const [query, setQuery] = useState("");
  const [pageError, setPageError] = useState<string | null>(null);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [imageAsk, setImageAsk] = useState<ImageAsk | null>(null);
  const [checkingKey, setCheckingKey] = useState<string | null>(null);

  const canCredentials = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));
  const credentials = queryView(useCredentialsQuery(orgId, canCredentials));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const deleteDeployment = useDeleteDeploymentMutation(orgId);
  const setEnabled = useSetDeploymentEnabledMutation(orgId);
  const checkModel = useCheckModelMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "deployment.write", orgId));
  const canPrice = Boolean(me && orgId && allowsAnyTeam(me, "price.read", orgId));
  const prices = queryView(usePricesQuery(orgId, canPrice));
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
    navigate(providerId ? `/models/new?provider=${encodeURIComponent(providerId)}` : "/models/new");
  }

  function openEdit(deployment: Deployment) {
    const search = providerId ? `?provider=${encodeURIComponent(providerId)}` : "";
    navigate(`/models/${deployment.id}/edit${search}`);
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
