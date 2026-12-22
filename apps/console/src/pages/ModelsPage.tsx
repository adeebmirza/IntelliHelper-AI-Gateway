import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { errorMessage } from "../lib/api/errors";
import { capabilityLabel } from "../lib/labels";
import {
  useCheckModelMutation,
  useCreateDeploymentMutation,
  useCredentialsQuery,
  useDeleteDeploymentMutation,
  useDeploymentsQuery,
  useRoutesQuery,
  useSetDeploymentEnabledMutation,
  useUpdateDeploymentMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { CAPABILITIES, type Capability, type Deployment } from "../types";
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
  capability: Capability;
};

function asCapability(value: string): Capability {
  return (CAPABILITIES as readonly string[]).includes(value) ? (value as Capability) : "text.chat";
}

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
  const createDeployment = useCreateDeploymentMutation(orgId);
  const updateDeployment = useUpdateDeploymentMutation(orgId);
  const deleteDeployment = useDeleteDeploymentMutation(orgId);
  const setEnabled = useSetDeploymentEnabledMutation(orgId);
  const checkModel = useCheckModelMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "deployment.write", orgId));
  const names = new Map((credentials.data ?? []).map((credential) => [credential.id, credential.name]));

  const rows = (deployments.data ?? []).filter((deployment) => {
    if (providerId && deployment.credential_id !== providerId) {
      return false;
    }
    const needle = query.trim().toLowerCase();
    return !needle || deployment.provider_model.toLowerCase().includes(needle);
  });

  function openAdd() {
    setDraft({
      mode: "add",
      deploymentId: null,
      credentialId: providerId,
      providerModel: "",
      capability: "text.chat",
    });
    setFormError(null);
  }

  function openEdit(deployment: Deployment) {
    setDraft({
      mode: "edit",
      deploymentId: deployment.id,
      credentialId: deployment.credential_id,
      providerModel: deployment.provider_model,
      capability: asCapability(deployment.capability),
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
    const body = {
      provider_model: draft.providerModel.trim(),
      capability: draft.capability,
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
          description="A model is the id the provider expects. Edit that id here. Check sends a short request with the saved provider key. Publish a route before an app can call the model through the gateway."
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
          </Field>
          <Field id="model-filter" label="Find a model">
            <Input
              id="model-filter"
              value={query}
              placeholder="Filter by model id"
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
              <TableHead scope="col">Model id</TableHead>
              <TableHead scope="col">Provider</TableHead>
              <TableHead scope="col">Used for</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {rows.map((deployment) => (
                <TableRow key={deployment.id}>
                  <TableCell className="font-medium">{deployment.provider_model}</TableCell>
                  <TableCell>{names.get(deployment.credential_id) ?? "Unknown provider"}</TableCell>
                  <TableCell>{capabilityLabel(deployment.capability)}</TableCell>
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
              Use the model id the provider documents. Check tries that id before you save. Chat and embeddings send a tiny request. Other kinds only confirm the id exists.
            </DialogDescription>
          </DialogHeader>
          {draft ? (
            <form className="mt-4 flex flex-col gap-4" onSubmit={save}>
              <Field id="deployment-credential" label="Provider">
                <NativeSelect
                  id="deployment-credential"
                  value={draft.credentialId}
                  onChange={(event) => patchDraft({ credentialId: event.target.value })}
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
              </Field>
              <Field id="deployment-model" label="Model id" hint="This is the name the provider expects. You can change it later.">
                <Input
                  id="deployment-model"
                  value={draft.providerModel}
                  onChange={(event) => patchDraft({ providerModel: event.target.value })}
                  required
                />
              </Field>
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
