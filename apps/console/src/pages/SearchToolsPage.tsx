import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { SEARCH_ENGINES, searchEngineById, type SearchEngine } from "../constants/searchEngines";
import { errorMessage } from "../lib/api/errors";
import {
  useCheckSearchMutation,
  useCreateCredentialMutation,
  useCreateDeploymentMutation,
  useCredentialsQuery,
  useDeleteCredentialMutation,
  useDeploymentsQuery,
  usePutRouteMutation,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import type { Credential, Deployment, Project, Route } from "../types";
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
import { PasswordInput } from "../ui-kit/components/ui/password-input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";

interface ConnectDraft {
  engine: SearchEngine;
  credentialId: string | null;
  name: string;
  baseUrl: string;
  secret: string;
  callName: string;
  projectId: string;
  options: Record<string, string>;
}

export function SearchToolsPage() {
  const { me, orgId } = useSession();
  const [draft, setDraft] = useState<ConnectDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testReport, setTestReport] = useState<{
    name: string;
    pending: boolean;
    ok: boolean;
    message: string;
    reply: string | null;
  } | null>(null);

  const credentials = queryView(useCredentialsQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const createCredential = useCreateCredentialMutation(orgId);
  const createDeployment = useCreateDeploymentMutation(orgId);
  const putRoute = usePutRouteMutation(orgId);
  const deleteCredential = useDeleteCredentialMutation(orgId);
  const checkSearch = useCheckSearchMutation(orgId);
  const canWrite = Boolean(me && orgId && allowsAnyTeam(me, "credential.create", orgId));
  const canTest = Boolean(me && orgId && allowsAnyTeam(me, "deployment.read", orgId));
  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const searchCredentials = (credentials.data ?? []).filter((credential) => credential.provider === "search");

  function engineDeployments(credentialId: string): Deployment[] {
    return (deployments.data ?? []).filter(
      (deployment) => deployment.credential_id === credentialId && deployment.capability === "search.query",
    );
  }

  function callNames(credentialId: string): Route[] {
    const ids = new Set(engineDeployments(credentialId).map((deployment) => deployment.id));
    return (routes.data ?? []).filter(
      (route) =>
        route.capability === "search.query" &&
        route.targets.some((target) => ids.has(target.deployment_id)),
    );
  }

  function openAdd() {
    const engine = SEARCH_ENGINES[0];
    setError(null);
    setDraft({
      engine,
      credentialId: null,
      name: "",
      baseUrl: engine.defaultBase,
      secret: "",
      callName: engine.id,
      projectId: projects.length === 1 ? projects[0].id : "",
      options: {},
    });
  }

  function chooseEngine(id: string) {
    const next = searchEngineById(id);
    if (!draft || !next) {
      return;
    }
    const previous = draft.engine;
    setDraft({
      ...draft,
      engine: next,
      baseUrl: draft.baseUrl === "" || draft.baseUrl === previous.defaultBase ? next.defaultBase : draft.baseUrl,
      callName: draft.callName === "" || draft.callName === previous.id ? next.id : draft.callName,
      options: {},
    });
  }

  function openPublish(engine: SearchEngine, credential: Credential) {
    setError(null);
    setDraft({
      engine,
      credentialId: credential.id,
      name: credential.name,
      baseUrl: credential.base_url,
      secret: "",
      callName: engine.id,
      projectId: projects.length === 1 ? projects[0].id : "",
      options: {},
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || !orgId) {
      return;
    }
    const projectId = draft.projectId || (projects.length === 1 ? projects[0].id : "");
    if (!projectId) {
      setError(TEXT.searchTools.noProject);
      return;
    }
    const callName = draft.callName.trim();
    if (!callName || callName.includes("/")) {
      setError(TEXT.searchTools.dialog.callNameHint);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let credentialId = draft.credentialId;
      if (!credentialId) {
        const created = await createCredential.mutateAsync({
          name: draft.name.trim(),
          provider: "search",
          base_url: draft.baseUrl.trim(),
          secret: draft.secret,
          anthropic_version_default: null,
          search_engine: draft.engine.id,
          search_options: draft.options,
        });
        credentialId = created.id;
      }
      let deployment = engineDeployments(credentialId)[0];
      if (!deployment) {
        deployment = await createDeployment.mutateAsync({
          credential_id: credentialId,
          provider_model: draft.engine.id,
          capability: "search.query",
        });
      }
      await putRoute.mutateAsync({
        projectId,
        model: callName,
        policy: {
          capability: "search.query",
          strategy: "priority",
          max_attempts: 2,
          per_try_timeout_ms: 30_000,
          total_timeout_ms: 60_000,
          targets: [{ position: 0, deployment_id: deployment.id, weight: 1 }],
        },
      });
      setDraft(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  function runTest(credential: Credential) {
    setTestingId(credential.id);
    setTestReport({
      name: credential.name,
      pending: true,
      ok: false,
      message: TEXT.searchTools.testing,
      reply: null,
    });
    checkSearch.mutate(credential.id, {
      onSuccess: (result) => {
        setTestingId(null);
        setTestReport({
          name: credential.name,
          pending: false,
          ok: result.ok,
          message: result.message,
          reply: result.reply,
        });
      },
      onError: (err) => {
        setTestingId(null);
        setTestReport({
          name: credential.name,
          pending: false,
          ok: false,
          message: errorMessage(err),
          reply: null,
        });
      },
    });
  }

  function remove(credential: Credential) {
    const names = callNames(credential.id).map((route) => route.public_model);
    const label = names.length > 0 ? `${credential.name} (${names.join(", ")})` : credential.name;
    if (!window.confirm(TEXT.searchTools.removeConfirm(label))) {
      return;
    }
    deleteCredential.mutate(
      { id: credential.id, cascade: true },
      { onError: (err) => setError(errorMessage(err)) },
    );
  }

  const loading = credentials.loading || deployments.loading || routes.loading || teams.loading;
  const loadError = credentials.error ?? deployments.error ?? routes.error ?? teams.error;

  return (
    <section className="mx-auto flex min-h-full w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.searchTools.header.title} description={TEXT.searchTools.header.description} />
        {canWrite ? (
          <Button type="button" variant="primary" onClick={openAdd}>
            {TEXT.searchTools.addSearchTool}
          </Button>
        ) : null}
      </div>
      {loading ? <Loading /> : null}
      {loadError ? (
        <ErrorBanner
          message={loadError}
          onRetry={() => {
            credentials.reload();
            deployments.reload();
            routes.reload();
            teams.reload();
          }}
        />
      ) : null}
      {error && !draft ? <FormError>{error}</FormError> : null}
      {!loading && !loadError && searchCredentials.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState>{TEXT.searchTools.empty}</EmptyState>
        </div>
      ) : null}
      {!loading && !loadError && searchCredentials.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.searchTools.columns.name}</TableHead>
              <TableHead scope="col">{TEXT.searchTools.columns.tool}</TableHead>
              <TableHead scope="col">{TEXT.searchTools.columns.baseUrl}</TableHead>
              <TableHead scope="col">{TEXT.searchTools.columns.call}</TableHead>
              <TableHead scope="col">{TEXT.searchTools.columns.action}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {searchCredentials.map((credential) => {
              const engine = searchEngineById(credential.search_engine ?? "");
              const names = callNames(credential.id);
              return (
                <TableRow key={credential.id}>
                  <TableCell className="font-medium">{credential.name}</TableCell>
                  <TableCell>{engine?.label ?? credential.search_engine}</TableCell>
                  <TableCell className="max-w-sm truncate">{credential.base_url}</TableCell>
                  <TableCell>
                    {names.length === 0
                      ? TEXT.searchTools.notPublished
                      : names.map((route) => `/v1/search/${encodeURIComponent(route.public_model)}`).join(", ")}
                  </TableCell>
                  <TableCell>
                    {canTest || canWrite ? (
                      <div className="flex flex-wrap gap-2">
                        {canTest ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={testingId === credential.id}
                            onClick={() => runTest(credential)}
                          >
                            {testingId === credential.id ? TEXT.searchTools.testing : TEXT.searchTools.test}
                          </Button>
                        ) : null}
                        {canWrite && names.length === 0 && engine ? (
                          <Button type="button" size="sm" variant="outline" onClick={() => openPublish(engine, credential)}>
                            {TEXT.searchTools.publish}
                          </Button>
                        ) : null}
                        {canWrite ? (
                          <Button type="button" size="sm" variant="destructive" onClick={() => remove(credential)}>
                            {TEXT.searchTools.remove}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}

      <Dialog open={testReport !== null} onOpenChange={(open) => (open ? undefined : setTestReport(null))}>
        <DialogContent size="sm">
          {testReport ? <SearchCheckResult report={testReport} onClose={() => setTestReport(null)} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={draft !== null} onOpenChange={(open) => (open ? undefined : setDraft(null))}>
        <DialogContent>
          {draft ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {draft.credentialId
                    ? TEXT.searchTools.dialog.publishTitle(draft.engine.label)
                    : TEXT.searchTools.dialog.title}
                </DialogTitle>
                <DialogDescription>{TEXT.searchTools.dialog.description}</DialogDescription>
              </DialogHeader>
              <form className="mt-4 flex flex-col gap-4" onSubmit={(event) => void save(event)}>
                {draft.credentialId ? null : (
                  <>
                    <Field id="search-name" label={TEXT.searchTools.dialog.nameLabel} hint={TEXT.searchTools.dialog.nameHint}>
                      <Input
                        id="search-name"
                        value={draft.name}
                        onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                        required
                      />
                    </Field>
                    <Field
                      id="search-engine"
                      label={TEXT.searchTools.dialog.engineLabel}
                      hint={TEXT.searchTools.dialog.engineHint}
                    >
                      <NativeSelect
                        id="search-engine"
                        value={draft.engine.id}
                        onChange={(event) => chooseEngine(event.target.value)}
                      >
                        {SEARCH_ENGINES.map((engine) => (
                          <option key={engine.id} value={engine.id}>
                            {engine.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </Field>
                    <Field
                      id="search-base-url"
                      label={TEXT.searchTools.dialog.baseUrlLabel}
                      hint={TEXT.searchTools.dialog.baseUrlHint}
                    >
                      <Input
                        id="search-base-url"
                        value={draft.baseUrl}
                        placeholder={TEXT.searchTools.dialog.baseUrlPlaceholder}
                        onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                        required={draft.engine.baseRequired}
                      />
                    </Field>
                    {draft.engine.fields.map((field) => (
                      <Field
                        key={field.name}
                        id={`search-option-${field.name}`}
                        label={field.label}
                        hint={field.name === "tool_name" ? TEXT.searchTools.dialog.toolHint : undefined}
                      >
                        <Input
                          id={`search-option-${field.name}`}
                          value={draft.options[field.name] ?? ""}
                          placeholder={field.name === "tool_name" ? "web-search-tool___WebSearch" : undefined}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              options: { ...draft.options, [field.name]: event.target.value },
                            })
                          }
                          required={field.required}
                        />
                      </Field>
                    ))}
                    <Field
                      id="search-secret"
                      label={
                        draft.engine.basicAuth
                          ? TEXT.searchTools.dialog.secretBasicLabel
                          : TEXT.searchTools.dialog.secretLabel
                      }
                      hint={
                        draft.engine.basicAuth
                          ? TEXT.searchTools.dialog.secretBasicHint
                          : draft.engine.id === "you_com"
                            ? TEXT.searchTools.dialog.youHint
                            : draft.engine.keyRequired
                              ? undefined
                              : TEXT.searchTools.dialog.secretOptionalHint
                      }
                    >
                      <PasswordInput
                        id="search-secret"
                        autoComplete="off"
                        value={draft.secret}
                        onChange={(event) => setDraft({ ...draft, secret: event.target.value })}
                        required={draft.engine.keyRequired}
                      />
                    </Field>
                  </>
                )}
                <Field
                  id="search-call-name"
                  label={TEXT.searchTools.dialog.callNameLabel}
                  hint={TEXT.searchTools.dialog.callNameHint}
                >
                  <Input
                    id="search-call-name"
                    value={draft.callName}
                    onChange={(event) => setDraft({ ...draft, callName: event.target.value })}
                    required
                  />
                </Field>
                <Field id="search-project" label={TEXT.searchTools.dialog.projectLabel} hint={TEXT.searchTools.dialog.projectHint}>
                  {projects.length === 0 ? (
                    <Link className="text-sm underline-offset-4 hover:underline" to="/projects">
                      {TEXT.searchTools.noProject}
                    </Link>
                  ) : (
                    <NativeSelect
                      id="search-project"
                      value={draft.projectId || (projects.length === 1 ? projects[0].id : "")}
                      onChange={(event) => setDraft({ ...draft, projectId: event.target.value })}
                      required
                    >
                      <option value="">{TEXT.searchTools.dialog.selectProject}</option>
                      {projects.map((project: Project) => (
                        <option key={project.id} value={project.id}>
                          {project.name}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                {error ? <FormError>{error}</FormError> : null}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setDraft(null)}>
                    {TEXT.searchTools.dialog.cancel}
                  </Button>
                  <Button type="submit" variant="primary" disabled={saving || projects.length === 0}>
                    {TEXT.searchTools.dialog.save}
                  </Button>
                </DialogFooter>
              </form>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function SearchCheckResult({
  report,
  onClose,
}: {
  report: { name: string; pending: boolean; ok: boolean; message: string; reply: string | null };
  onClose: () => void;
}) {
  const answered = !report.pending && report.ok;
  const failed = !report.pending && !report.ok;
  const mark = answered
    ? "bg-emerald-500/15 text-emerald-600"
    : failed
      ? "bg-destructive/10 text-destructive"
      : "bg-muted text-muted-foreground";
  return (
    <div className="flex flex-col items-center pt-2 text-center">
      <span className={`flex size-14 items-center justify-center rounded-full ${mark}`}>
        {answered ? <CheckIcon className="size-7" strokeWidth={2.5} /> : null}
        {failed ? <CloseIcon className="size-7" /> : null}
        {report.pending ? <span className="text-sm font-semibold">…</span> : null}
      </span>
      <DialogHeader className="mt-4 items-center pr-0 text-center sm:text-center">
        <DialogTitle>
          {report.pending
            ? TEXT.searchTools.checkResult.checkingTitle
            : answered
              ? TEXT.searchTools.checkResult.answeredTitle
              : TEXT.searchTools.checkResult.failedTitle}
        </DialogTitle>
        <DialogDescription>{report.name}</DialogDescription>
      </DialogHeader>
      {answered && report.reply ? (
        <dl className="mt-5 w-full overflow-hidden rounded-xl border border-border text-left text-sm">
          <div className="border-b border-border px-4 py-3">
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {TEXT.searchTools.checkResult.queryLabel}
            </dt>
            <dd className="mt-1">{TEXT.searchTools.checkResult.query}</dd>
          </div>
          <div className="bg-emerald-500/10 px-4 py-3">
            <dt className="text-xs font-medium uppercase tracking-wide text-emerald-700">
              {TEXT.searchTools.checkResult.resultsLabel}
            </dt>
            <dd className="mt-1 text-lg font-semibold text-foreground">{report.reply}</dd>
          </div>
        </dl>
      ) : null}
      {answered && !report.reply ? (
        <p className="mt-5 text-sm text-muted-foreground">{report.message}</p>
      ) : null}
      {failed ? (
        <p className="mt-5 w-full rounded-xl border border-border bg-muted/40 px-4 py-3 text-left text-sm break-words">
          {report.message}
        </p>
      ) : null}
      {report.pending ? <p className="mt-5 text-sm text-muted-foreground">{report.message}</p> : null}
      <DialogFooter className="mt-5 w-full sm:justify-center">
        <Button type="button" variant="outline" className="w-full" onClick={onClose} disabled={report.pending}>
          {TEXT.searchTools.checkResult.close}
        </Button>
      </DialogFooter>
    </div>
  );
}
