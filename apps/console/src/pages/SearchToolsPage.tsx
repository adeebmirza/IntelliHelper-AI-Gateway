import { useRef, useState, type SubmitEvent } from "react";
import { Link } from "react-router-dom";

import { CheckExchange, CheckResult } from "../components/CheckResult";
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
  const created = useRef<{ credentialId: string | null; deployment: Deployment | null }>({
    credentialId: null,
    deployment: null,
  });
  const saveAttempt = useRef(0);

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "credential.read", orgId));
  const credentials = queryView(useCredentialsQuery(orgId, canRead));
  const deployments = queryView(useDeploymentsQuery(orgId, canRead));
  const routes = queryView(useRoutesQuery(orgId, canRead));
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

  function resetCreated() {
    created.current = { credentialId: null, deployment: null };
  }

  function soleProjectId(): string {
    const only = projects.length === 1 ? projects[0] : undefined;
    return only?.id ?? "";
  }

  function openAdd() {
    const engine = SEARCH_ENGINES[0];
    if (!engine) {
      return;
    }
    resetCreated();
    setError(null);
    setDraft({
      engine,
      credentialId: null,
      name: "",
      baseUrl: engine.defaultBase,
      secret: "",
      callName: engine.id,
      projectId: soleProjectId(),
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
    resetCreated();
    setError(null);
    setDraft({
      engine,
      credentialId: credential.id,
      name: credential.name,
      baseUrl: credential.base_url,
      secret: "",
      callName: engine.id,
      projectId: soleProjectId(),
      options: {},
    });
  }

  function closeDraft() {
    saveAttempt.current += 1;
    resetCreated();
    setDraft(null);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || !orgId) {
      return;
    }
    const projectId = draft.projectId || soleProjectId();
    if (!projectId) {
      setError(TEXT.searchTools.noProject);
      return;
    }
    const callName = draft.callName.trim();
    if (!callName || callName.includes("/")) {
      setError(TEXT.searchTools.dialog.callNameHint);
      return;
    }
    const ticket = saveAttempt.current;
    setSaving(true);
    setError(null);
    try {
      let credentialId = draft.credentialId ?? created.current.credentialId;
      if (!credentialId) {
        const credential = await createCredential.mutateAsync({
          name: draft.name.trim(),
          provider: "search",
          base_url: draft.baseUrl.trim(),
          secret: draft.secret,
          anthropic_version_default: null,
          search_engine: draft.engine.id,
          search_options: draft.options,
        });
        if (saveAttempt.current !== ticket) {
          return;
        }
        credentialId = credential.id;
        created.current.credentialId = credentialId;
        setDraft((current) => (current ? { ...current, credentialId } : current));
      }
      let deployment =
        created.current.deployment ??
        engineDeployments(credentialId).find((item) => item.capability === "search.query");
      if (!deployment) {
        deployment = await createDeployment.mutateAsync({
          credential_id: credentialId,
          provider_model: draft.engine.id,
          capability: "search.query",
        });
        if (saveAttempt.current !== ticket) {
          return;
        }
        created.current.deployment = deployment;
      }
      if (saveAttempt.current !== ticket) {
        return;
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
      if (saveAttempt.current !== ticket) {
        return;
      }
      closeDraft();
    } catch (err) {
      if (saveAttempt.current === ticket) {
        setError(errorMessage(err));
      }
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

  const loading =
    (canRead && (credentials.loading || deployments.loading || routes.loading)) || teams.loading;
  const loadError = canRead
    ? credentials.error ?? deployments.error ?? routes.error ?? teams.error
    : teams.error;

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
            teams.reload();
            if (canRead) {
              credentials.reload();
              deployments.reload();
              routes.reload();
            }
          }}
        />
      ) : null}
      {error && !draft ? <FormError>{error}</FormError> : null}
      {!canRead ? <EmptyState>{TEXT.searchTools.restricted}</EmptyState> : null}
      {canRead && !loading && !loadError && searchCredentials.length === 0 ? (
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

      <Dialog open={draft !== null} onOpenChange={(open) => (open ? undefined : closeDraft())}>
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
                      <Combobox
                        id="search-engine"
                        options={SEARCH_ENGINES.map((engine) => ({
                          value: engine.id,
                          label: engine.label,
                          keywords: [engine.id],
                        }))}
                        value={draft.engine.id}
                        searchPlaceholder={TEXT.searchTools.dialog.searchEngines}
                        emptyMessage={TEXT.searchTools.dialog.noEngineMatch}
                        onValueChange={chooseEngine}
                      />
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
                          placeholder={field.name === "tool_name" ? TEXT.searchTools.dialog.toolPlaceholder : undefined}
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
                    <Combobox
                      id="search-project"
                      options={[
                        { value: "", label: TEXT.searchTools.dialog.selectProject },
                        ...projects.map((project: Project) => ({
                          value: project.id,
                          label: project.name,
                        })),
                      ]}
                      value={draft.projectId || soleProjectId()}
                      placeholder={TEXT.searchTools.dialog.selectProject}
                      searchPlaceholder={TEXT.common.search}
                      emptyMessage={TEXT.common.noMatch}
                      onValueChange={(next) => setDraft({ ...draft, projectId: next })}
                    />
                  )}
                </Field>
                {error ? <FormError>{error}</FormError> : null}
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={closeDraft}>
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
  const title = report.pending
    ? TEXT.searchTools.checkResult.checkingTitle
    : answered
      ? TEXT.searchTools.checkResult.answeredTitle
      : TEXT.searchTools.checkResult.failedTitle;
  return (
    <CheckResult
      pending={report.pending}
      ok={report.ok}
      title={title}
      subject={report.name}
      closeLabel={TEXT.searchTools.checkResult.close}
      onClose={onClose}
    >
      {answered && report.reply ? (
        <CheckExchange
          sentLabel={TEXT.searchTools.checkResult.queryLabel}
          sent={TEXT.searchTools.checkResult.query}
          replyLabel={TEXT.searchTools.checkResult.resultsLabel}
          reply={report.reply}
        />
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
    </CheckResult>
  );
}
