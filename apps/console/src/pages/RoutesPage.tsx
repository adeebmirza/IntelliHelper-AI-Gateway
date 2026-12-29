import { useState, type SubmitEvent } from "react";

import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { suggestedCallName } from "../lib/callName";
import {
  useDeploymentsQuery,
  usePutRouteMutation,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { capabilityLabel, strategyLabel } from "../lib/labels";
import { allows } from "../rbac";
import { useSession } from "../session";
import {
  asCapability,
  CAPABILITIES,
  isReserved,
  type Capability,
  type Project,
  type Route,
  type Strategy,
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
import { TypographyMuted, TypographyP } from "../ui-kit/components/ui/typography";

interface TargetDraft {
  deployment_id: string;
  weight: number;
}

const EMPTY_TARGET: TargetDraft = { deployment_id: "", weight: 1 };

export function RoutesPage() {
  const { me, orgId } = useSession();
  const [projectFilter, setProjectFilter] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [publicModel, setPublicModel] = useState("");
  const [capability, setCapability] = useState<Capability>("text.chat");
  const [strategy, setStrategy] = useState<Strategy>("priority");
  const [maxAttempts, setMaxAttempts] = useState(2);
  const [perTryTimeoutMs, setPerTryTimeoutMs] = useState(30_000);
  const [totalTimeoutMs, setTotalTimeoutMs] = useState(60_000);
  const [targets, setTargets] = useState<TargetDraft[]>([{ ...EMPTY_TARGET }]);
  const [error, setError] = useState<string | null>(null);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const putRoute = usePutRouteMutation(orgId);

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const deploymentNames = new Map(
    (deployments.data ?? []).map((deployment) => [
      deployment.id,
      deployment.alias
        ? TEXT.routes.modelDisplay(deployment.alias, deployment.provider_model)
        : deployment.provider_model,
    ]),
  );
  const selected = projects.find((project) => project.id === projectId) ?? null;
  const available = (deployments.data ?? []).filter(
    (deployment) => deployment.enabled && deployment.capability === capability,
  );

  function canWriteProject(project: Project): boolean {
    return Boolean(
      me &&
        orgId &&
        allows(me, "policy.write", {
          orgId,
          teamId: project.team_id,
          environment: project.environment,
        }) &&
        (project.environment !== "production" ||
          allows(me, "policy.write_production", {
            orgId,
            teamId: project.team_id,
            environment: project.environment,
          })),
    );
  }

  const canWrite = selected ? canWriteProject(selected) : false;
  const canAdd = projects.some((project) => canWriteProject(project));

  function resetDraft() {
    setEditing(false);
    setProjectId(projects.length === 1 ? (projects[0]?.id ?? "") : "");
    setPublicModel("");
    setCapability("text.chat");
    setStrategy("priority");
    setMaxAttempts(2);
    setPerTryTimeoutMs(30_000);
    setTotalTimeoutMs(60_000);
    setTargets([{ ...EMPTY_TARGET }]);
    setError(null);
  }

  function openCreate() {
    resetDraft();
    setOpen(true);
  }

  function openEdit(route: Route) {
    setEditing(true);
    setProjectId(route.project_id);
    setPublicModel(route.public_model);
    setCapability(asCapability(route.capability));
    setStrategy(route.strategy as Strategy);
    setMaxAttempts(route.max_attempts);
    setPerTryTimeoutMs(route.per_try_timeout_ms);
    setTotalTimeoutMs(route.total_timeout_ms);
    setTargets(
      route.targets.length > 0
        ? route.targets.map((target) => ({
            deployment_id: target.deployment_id,
            weight: target.weight,
          }))
        : [{ ...EMPTY_TARGET }],
    );
    setError(null);
    setOpen(true);
  }

  function close() {
    setOpen(false);
    setError(null);
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (!projectId) {
      setError(TEXT.routes.dialog.selectProject);
      return;
    }
    if (targets.some((target) => target.deployment_id === "")) {
      setError(TEXT.routes.dialog.selectModel);
      return;
    }
    if (!publicModel) {
      return;
    }
    const name = publicModel.trim();
    const targetIds = targets.map((target) => target.deployment_id);
    const named = (deployments.data ?? []).find(
      (deployment) => deployment.alias && deployment.alias.toLowerCase() === name.toLowerCase(),
    );
    if (named?.alias && (named.alias !== name || !targetIds.includes(named.id))) {
      setError(TEXT.routes.nameTaken);
      return;
    }
    const linked = (deployments.data ?? []).find(
      (deployment) => deployment.alias && targetIds.includes(deployment.id) && deployment.alias !== name,
    );
    if (linked?.alias) {
      setError(TEXT.routes.linkedAlias(linked.alias));
      return;
    }
    setError(null);
    putRoute.mutate(
      {
        projectId,
        model: name,
        policy: {
          capability,
          strategy,
          max_attempts: maxAttempts,
          per_try_timeout_ms: perTryTimeoutMs,
          total_timeout_ms: totalTimeoutMs,
          targets: targets.map((target, index) => ({
            position: index,
            deployment_id: target.deployment_id,
            weight: target.weight,
          })),
        },
      },
      {
        onSuccess: () => close(),
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  const visible = (routes.data ?? []).filter((route) => {
    if (projectFilter && route.project_id !== projectFilter) {
      return false;
    }
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return true;
    }
    const project = projectNames.get(route.project_id) ?? route.project_id;
    const answered = route.targets
      .map((target) => deploymentNames.get(target.deployment_id) ?? "")
      .join(" ");
    return (
      route.public_model.toLowerCase().includes(needle) ||
      project.toLowerCase().includes(needle) ||
      answered.toLowerCase().includes(needle)
    );
  });

  const ready = targets.length > 0 && targets.every((target) => target.deployment_id !== "");

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.routes.header.title} description={TEXT.routes.header.description} />
        {canAdd ? (
          <Button type="button" variant="primary" onClick={openCreate}>
            {TEXT.routes.addRoute}
          </Button>
        ) : null}
      </div>

      {routes.loading || teams.loading ? <Loading /> : null}
      {routes.error ? <ErrorBanner message={routes.error} onRetry={routes.reload} /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}

      {!teams.loading && !teams.error && projects.length === 0 ? (
        <EmptyState>{TEXT.routes.emptyNoProject}</EmptyState>
      ) : null}

      {projects.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          <Field id="route-project-filter" label={TEXT.routes.projectLabel}>
            <Combobox
              id="route-project-filter"
              options={[
                { value: "", label: TEXT.routes.allProjects },
                ...projects.map((project) => ({ value: project.id, label: project.name })),
              ]}
              value={projectFilter}
              placeholder={TEXT.routes.allProjects}
              searchPlaceholder={TEXT.common.search}
              emptyMessage={TEXT.common.noMatch}
              onValueChange={setProjectFilter}
            />
          </Field>
          <Field id="route-filter" label={TEXT.routes.findLabel}>
            <Input
              id="route-filter"
              value={query}
              placeholder={TEXT.routes.findPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
            />
          </Field>
        </div>
      ) : null}

      {!routes.loading && !routes.error && projects.length > 0 && visible.length === 0 ? (
        <EmptyState>
          {routes.data?.length ? TEXT.routes.emptyFiltered : TEXT.routes.empty}
        </EmptyState>
      ) : null}

      {visible.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{TEXT.routes.columns.modelName}</TableHead>
              <TableHead scope="col">{TEXT.routes.columns.project}</TableHead>
              <TableHead scope="col">{TEXT.routes.columns.answersWith}</TableHead>
              <TableHead scope="col">{TEXT.routes.columns.usedFor}</TableHead>
              <TableHead scope="col">{TEXT.routes.columns.action}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {visible.map((route) => {
              const names = route.targets.map((target) => {
                const deployment = (deployments.data ?? []).find((item) => item.id === target.deployment_id);
                return {
                  id: target.deployment_id,
                  label: deploymentNames.get(target.deployment_id) ?? TEXT.routes.missingModel,
                  logo: deployment?.provider_model ?? deployment?.alias ?? "",
                };
              });
              const separator =
                route.strategy === "weighted" ? ", " : TEXT.routes.sequentialSeparator;
              return (
                <TableRow key={`${route.project_id}/${route.public_model}`}>
                  <TableCell className="font-medium">
                    <span className="inline-flex items-center gap-2">
                      <ModelLogo name={route.public_model} hint={names[0]?.logo} />
                      {route.public_model}
                    </span>
                  </TableCell>
                  <TableCell>{projectNames.get(route.project_id) ?? route.project_id}</TableCell>
                  <TableCell>
                    {names.length === 0 ? (
                      TEXT.routes.noModel
                    ) : (
                      <span className="inline-flex flex-wrap items-center gap-x-1 gap-y-1">
                        {names.map((target, index) => (
                          <span key={`${target.id}-${index}`} className="inline-flex items-center gap-1.5">
                            {index > 0 ? <span>{separator}</span> : null}
                            {target.logo ? <ModelLogo name={target.logo} /> : null}
                            {target.label}
                          </span>
                        ))}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    {capabilityLabel(route.capability)} ({route.capability})
                    {isReserved(route.capability) ? (
                      <span> {TEXT.routes.notAvailable}</span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <Button type="button" size="sm" variant="outline" onClick={() => openEdit(route)}>
                      {TEXT.routes.edit}
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}

      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setOpen(true);
          } else {
            close();
          }
        }}
      >
        <DialogContent size="lg" className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editing ? TEXT.routes.dialog.editTitle : TEXT.routes.dialog.addTitle}
            </DialogTitle>
            <DialogDescription>
              {editing
                ? TEXT.routes.dialog.editDescription
                : TEXT.routes.dialog.addDescription}
            </DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={save}>
            <Field id="route-project" label={TEXT.routes.dialog.projectLabel}>
              <Combobox
                id="route-project"
                options={[
                  { value: "", label: TEXT.routes.dialog.selectProject },
                  ...projects.map((project) => ({
                    value: project.id,
                    label: TEXT.routes.dialog.projectOption(project.name, project.environment),
                  })),
                ]}
                value={projectId}
                placeholder={TEXT.routes.dialog.selectProject}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.common.noMatch}
                disabled={editing}
                onValueChange={setProjectId}
              />
            </Field>
            <Field
              id="route-model"
              label={TEXT.routes.dialog.modelNameLabel}
              hint={TEXT.routes.dialog.modelNameHint}
            >
              <Input
                id="route-model"
                value={publicModel}
                disabled={editing}
                onChange={(event) => setPublicModel(event.target.value)}
                required
              />
            </Field>
            <Field
              id="route-capability"
              label={TEXT.routes.dialog.capabilityLabel}
              hint={TEXT.routes.dialog.capabilityHint}
            >
              <NativeSelect
                id="route-capability"
                value={capability}
                onChange={(event) => {
                  setCapability(event.target.value as Capability);
                  setTargets([{ ...EMPTY_TARGET }]);
                }}
              >
                {CAPABILITIES.map((value) => (
                  <option key={value} value={value}>
                    {capabilityLabel(value)}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            {isReserved(capability) ? (
              <TypographyP className="mt-0 text-sm text-muted-foreground">
                {TEXT.routes.dialog.reservedNote}
              </TypographyP>
            ) : null}
            <Field id="route-strategy" label={TEXT.routes.dialog.strategyLabel}>
              <NativeSelect
                id="route-strategy"
                value={strategy}
                onChange={(event) => setStrategy(event.target.value as Strategy)}
              >
                <option value="priority">{TEXT.routes.dialog.strategyPriority}</option>
                <option value="weighted">{TEXT.routes.dialog.strategyWeighted}</option>
              </NativeSelect>
            </Field>
            <TypographyMuted className="mt-0">
              {strategyLabel(strategy)}
              {TEXT.routes.strategySuffix}
            </TypographyMuted>

            {available.length === 0 ? (
              <EmptyState>{TEXT.routes.dialog.noModelSetUp}</EmptyState>
            ) : null}
            {targets.map((target, index) => (
              <div className="flex flex-col gap-3 rounded-2xl border border-border p-4" key={index}>
                <Field
                  id={`target-deployment-${index}`}
                  label={
                    index === 0
                      ? TEXT.routes.dialog.answersWith
                      : TEXT.routes.dialog.backupLabel(index)
                  }
                >
                  <Combobox
                    id={`target-deployment-${index}`}
                    options={[
                      { value: "", label: TEXT.routes.dialog.selectModel },
                      ...available.map((deployment) => ({
                        value: deployment.id,
                        label: deployment.provider_model,
                        keywords: [deployment.alias ?? ""],
                      })),
                    ]}
                    value={target.deployment_id}
                    placeholder={TEXT.routes.dialog.selectModel}
                    searchPlaceholder={TEXT.common.search}
                    emptyMessage={TEXT.common.noMatch}
                    onValueChange={(deploymentId) => {
                      setTargets((current) =>
                        current.map((entry, position) =>
                          position === index ? { ...entry, deployment_id: deploymentId } : entry,
                        ),
                      );
                      if (index === 0 && !editing && deploymentId) {
                        const selectedDeployment = (deployments.data ?? []).find((item) => item.id === deploymentId);
                        const model =
                          selectedDeployment?.alias ||
                          (selectedDeployment ? suggestedCallName(selectedDeployment.provider_model) : "");
                        setPublicModel((current) => (current === "" && model ? model : current));
                      }
                    }}
                  />
                </Field>
                {strategy === "weighted" ? (
                  <Field
                    id={`target-weight-${index}`}
                    label={TEXT.routes.dialog.weightLabel}
                    hint={TEXT.routes.dialog.weightHint}
                  >
                    <Input
                      id={`target-weight-${index}`}
                      type="number"
                      min={0}
                      max={1000}
                      value={target.weight}
                      onChange={(event) =>
                        setTargets((current) =>
                          current.map((entry, position) =>
                            position === index ? { ...entry, weight: Number(event.target.value) } : entry,
                          ),
                        )
                      }
                    />
                  </Field>
                ) : null}
                {targets.length > 1 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setTargets((current) => current.filter((_entry, position) => position !== index))}
                  >
                    {TEXT.routes.dialog.remove}
                  </Button>
                ) : null}
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              onClick={() => setTargets((current) => [...current, { ...EMPTY_TARGET }])}
              disabled={targets.length >= 8}
            >
              {TEXT.routes.dialog.addBackup}
            </Button>

            <details className="rounded-2xl border border-border p-4">
              <summary className="cursor-pointer text-sm font-medium">
                {TEXT.routes.dialog.advancedSummary}
              </summary>
              <div className="mt-4 flex flex-col gap-4">
                <Field
                  id="route-attempts"
                  label={TEXT.routes.dialog.maxAttemptsLabel}
                  hint={TEXT.routes.dialog.maxAttemptsHint}
                >
                  <Input
                    id="route-attempts"
                    type="number"
                    min={1}
                    max={3}
                    value={maxAttempts}
                    onChange={(event) => setMaxAttempts(Number(event.target.value))}
                  />
                </Field>
                <Field id="route-per-try" label={TEXT.routes.dialog.perTryTimeoutLabel}>
                  <Input
                    id="route-per-try"
                    type="number"
                    min={1}
                    value={perTryTimeoutMs}
                    onChange={(event) => setPerTryTimeoutMs(Number(event.target.value))}
                  />
                </Field>
                <Field id="route-total" label={TEXT.routes.dialog.totalTimeoutLabel}>
                  <Input
                    id="route-total"
                    type="number"
                    min={1}
                    value={totalTimeoutMs}
                    onChange={(event) => setTotalTimeoutMs(Number(event.target.value))}
                  />
                </Field>
              </div>
            </details>

            {error ? <FormError>{error}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                {TEXT.routes.dialog.cancel}
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={!canWrite || putRoute.isPending || !ready || !projectId}
              >
                {TEXT.routes.dialog.saveRoute}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
