import { useState, type FormEvent } from "react";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { errorMessage } from "../lib/api/errors";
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
      deployment.alias ? `${deployment.alias} · ${deployment.provider_model}` : deployment.provider_model,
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
    setProjectId(projects.length === 1 ? projects[0].id : "");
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
    setCapability(route.capability as Capability);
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

  function save(event: FormEvent) {
    event.preventDefault();
    if (!projectId || !publicModel) {
      return;
    }
    const name = publicModel.trim();
    const targetIds = targets.map((target) => target.deployment_id);
    const named = (deployments.data ?? []).find(
      (deployment) => deployment.alias && deployment.alias.toLowerCase() === name.toLowerCase(),
    );
    if (named && (targetIds.length !== 1 || targetIds[0] !== named.id || named.alias !== name)) {
      setError("That name is already used by another model.");
      return;
    }
    const linked = (deployments.data ?? []).find(
      (deployment) =>
        deployment.alias &&
        targetIds.includes(deployment.id) &&
        (targetIds.length !== 1 || deployment.alias !== name),
    );
    if (linked?.alias) {
      setError(`Call this model “${linked.alias}”. It cannot share a route with another model.`);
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
        <PageHeader
          title="Routes"
          description="A route is the model name an app sends. It points at one or more models you already added. Without a route, that call is not found."
        />
        {canAdd ? (
          <Button type="button" variant="primary" onClick={openCreate}>
            Add route
          </Button>
        ) : null}
      </div>

      {routes.loading || teams.loading ? <Loading /> : null}
      {routes.error ? <ErrorBanner message={routes.error} onRetry={routes.reload} /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}

      {!teams.loading && !teams.error && projects.length === 0 ? (
        <EmptyState>Create a project before you add a route.</EmptyState>
      ) : null}

      {projects.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          <Field id="route-project-filter" label="Project">
            <NativeSelect
              id="route-project-filter"
              value={projectFilter}
              onChange={(event) => setProjectFilter(event.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field id="route-filter" label="Find a route">
            <Input
              id="route-filter"
              value={query}
              placeholder="Filter by model name"
              onChange={(event) => setQuery(event.target.value)}
            />
          </Field>
        </div>
      ) : null}

      {!routes.loading && !routes.error && projects.length > 0 && visible.length === 0 ? (
        <EmptyState>
          {routes.data?.length ? "No routes match this filter." : "No routes yet. Add the model name your app will send."}
        </EmptyState>
      ) : null}

      {visible.length > 0 ? (
        <Table animated={false}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Model name</TableHead>
              <TableHead scope="col">Project</TableHead>
              <TableHead scope="col">Answers with</TableHead>
              <TableHead scope="col">Used for</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody animated={false}>
            {visible.map((route) => {
              const names = route.targets.map(
                (target) => deploymentNames.get(target.deployment_id) ?? "Missing model",
              );
              const answered =
                names.length === 0
                  ? "No model"
                  : route.strategy === "weighted"
                    ? names.join(", ")
                    : names.join(", then ");
              return (
                <TableRow key={`${route.project_id}/${route.public_model}`}>
                  <TableCell className="font-medium">{route.public_model}</TableCell>
                  <TableCell>{projectNames.get(route.project_id) ?? route.project_id}</TableCell>
                  <TableCell>{answered}</TableCell>
                  <TableCell>
                    {capabilityLabel(route.capability)} ({route.capability})
                    {isReserved(route.capability) ? <span> not available</span> : null}
                  </TableCell>
                  <TableCell>
                    <Button type="button" size="sm" variant="outline" onClick={() => openEdit(route)}>
                      Edit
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
            <DialogTitle>{editing ? "Edit route" : "Add a route"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Saving replaces this route. The model name stays the same, because that is what apps already send."
                : "Choose the project, the name the app sends, and which model answers."}
            </DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={save}>
            <Field id="route-project" label="Project">
              <NativeSelect
                id="route-project"
                value={projectId}
                disabled={editing}
                onChange={(event) => setProjectId(event.target.value)}
                required
              >
                <option value="">Select a project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name} ({project.environment})
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              id="route-model"
              label="Model name"
              hint="This is the model field in the app request. It can be your own name, and it cannot already belong to another model."
            >
              <Input
                id="route-model"
                value={publicModel}
                disabled={editing}
                onChange={(event) => setPublicModel(event.target.value)}
                required
              />
            </Field>
            <Field id="route-capability" label="Capability" hint="Chat is what /v1/chat/completions uses.">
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
                Not available. The gateway answers this path with 501 until an adapter ships.
              </TypographyP>
            ) : null}
            <Field id="route-strategy" label="If a model fails">
              <NativeSelect
                id="route-strategy"
                value={strategy}
                onChange={(event) => setStrategy(event.target.value as Strategy)}
              >
                <option value="priority">Try the next model</option>
                <option value="weighted">Split calls by weight</option>
              </NativeSelect>
            </Field>
            <TypographyMuted className="mt-0">{strategyLabel(strategy)}.</TypographyMuted>

            {available.length === 0 ? (
              <EmptyState>No enabled model is set up for this kind of request. Add one on the Models page.</EmptyState>
            ) : null}
            {targets.map((target, index) => (
              <div className="flex flex-col gap-3 rounded-2xl border border-border p-4" key={index}>
                <Field id={`target-deployment-${index}`} label={index === 0 ? "Answers with" : `Backup ${index}`}>
                  <NativeSelect
                    id={`target-deployment-${index}`}
                    value={target.deployment_id}
                    onChange={(event) => {
                      const deploymentId = event.target.value;
                      setTargets((current) =>
                        current.map((entry, position) =>
                          position === index ? { ...entry, deployment_id: deploymentId } : entry,
                        ),
                      );
                      if (index === 0 && !editing && deploymentId) {
                        const selectedDeployment = (deployments.data ?? []).find((item) => item.id === deploymentId);
                        const model = selectedDeployment?.alias || selectedDeployment?.provider_model;
                        setPublicModel((current) => (current === "" && model ? model : current));
                      }
                    }}
                  >
                    <option value="">Select a model</option>
                    {available.map((deployment) => (
                      <option key={deployment.id} value={deployment.id}>
                        {deployment.provider_model}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
                {strategy === "weighted" ? (
                  <Field id={`target-weight-${index}`} label="Weight" hint="Higher gets more of the calls. 0 to 1000.">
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
                    Remove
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
              Add a backup model
            </Button>

            <details className="rounded-2xl border border-border p-4">
              <summary className="cursor-pointer text-sm font-medium">Timeouts and retries</summary>
              <div className="mt-4 flex flex-col gap-4">
                <Field id="route-attempts" label="Max attempts" hint="Between 1 and 3.">
                  <Input
                    id="route-attempts"
                    type="number"
                    min={1}
                    max={3}
                    value={maxAttempts}
                    onChange={(event) => setMaxAttempts(Number(event.target.value))}
                  />
                </Field>
                <Field id="route-per-try" label="Per-try timeout (ms)">
                  <Input
                    id="route-per-try"
                    type="number"
                    min={1}
                    value={perTryTimeoutMs}
                    onChange={(event) => setPerTryTimeoutMs(Number(event.target.value))}
                  />
                </Field>
                <Field id="route-total" label="Total timeout (ms)">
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
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={!canWrite || putRoute.isPending || !ready}>
                Save route
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
