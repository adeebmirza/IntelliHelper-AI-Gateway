import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import {
  useDeploymentsQuery,
  usePutRouteMutation,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allows } from "../rbac";
import { useSession } from "../session";
import { CAPABILITIES, isReserved, type Capability, type Route, type Strategy } from "../types";

import { Button } from "../ui-kit/components/ui/button";
import { Input } from "../ui-kit/components/ui/input";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import {
  TypographyH2,
  TypographyH3,
  TypographyH4,
  TypographyP,
} from "../ui-kit/components/ui/typography";

interface TargetDraft {
  deployment_id: string;
  weight: number;
}

export function RoutesPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [publicModel, setPublicModel] = useState("");
  const [capability, setCapability] = useState<Capability>("text.chat");
  const [strategy, setStrategy] = useState<Strategy>("priority");
  const [maxAttempts, setMaxAttempts] = useState(2);
  const [perTryTimeoutMs, setPerTryTimeoutMs] = useState(30_000);
  const [totalTimeoutMs, setTotalTimeoutMs] = useState(60_000);
  const [targets, setTargets] = useState<TargetDraft[]>([]);
  const [error, setError] = useState<string | null>(null);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const routes = queryView(useRoutesQuery(orgId));
  const deployments = queryView(useDeploymentsQuery(orgId));
  const putRoute = usePutRouteMutation(orgId);

  const projects = (teams.data ?? []).flatMap((entry) => entry.projects);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const selected = projects.find((project) => project.id === projectId) ?? null;
  const available = (deployments.data ?? []).filter(
    (deployment) => deployment.enabled && deployment.capability === capability,
  );

  const canWrite = Boolean(
    me &&
      orgId &&
      selected &&
      allows(me, "policy.write", {
        orgId,
        teamId: selected.team_id,
        environment: selected.environment,
      }) &&
      (selected.environment !== "production" ||
        allows(me, "policy.write_production", {
          orgId,
          teamId: selected.team_id,
          environment: selected.environment,
        })),
  );

  function edit(route: Route) {
    setProjectId(route.project_id);
    setPublicModel(route.public_model);
    setCapability(route.capability as Capability);
    setStrategy(route.strategy as Strategy);
    setMaxAttempts(route.max_attempts);
    setPerTryTimeoutMs(route.per_try_timeout_ms);
    setTotalTimeoutMs(route.total_timeout_ms);
    setTargets(
      route.targets.map((target) => ({
        deployment_id: target.deployment_id,
        weight: target.weight,
      })),
    );
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!projectId || !publicModel) {
      return;
    }
    setError(null);
    putRoute.mutate(
      {
        projectId,
        model: publicModel,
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
      { onError: (err) => setError(errorMessage(err)) },
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <TypographyH2 className="border-0 pb-0 text-2xl">Routes</TypographyH2>
      {routes.loading ? <Loading /> : null}
      {routes.error ? <ErrorBanner message={routes.error} onRetry={routes.reload} /> : null}
      {!routes.loading && !routes.error && routes.data?.length === 0 ? (
        <EmptyState>No routes. Requests will 404.</EmptyState>
      ) : null}
      {routes.data && routes.data.length > 0 ? (
        <Table>
          <TableCaption>Route policies</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Project</TableHead>
              <TableHead scope="col">Model alias</TableHead>
              <TableHead scope="col">Capability</TableHead>
              <TableHead scope="col">Strategy</TableHead>
              <TableHead scope="col">Targets</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {routes.data.map((route) => (
              <TableRow key={`${route.project_id}/${route.public_model}`}>
                <TableCell>{projectNames.get(route.project_id) ?? route.project_id}</TableCell>
                <TableCell>{route.public_model}</TableCell>
                <TableCell>
                  {route.capability}
                  {isReserved(route.capability) ? <span> not available</span> : null}
                </TableCell>
                <TableCell>{route.strategy}</TableCell>
                <TableCell>{route.targets.length}</TableCell>
                <TableCell>
                  <Button type="button" onClick={() => edit(route)}>
                    Edit
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void save(event)}>
        <TypographyH3 className="text-xl">Route editor</TypographyH3>
        <TypographyP className="mt-0 text-sm text-muted-foreground">
          Saving replaces the whole policy for this project and model alias.
        </TypographyP>
        <Field id="route-project" label="Project">
          <NativeSelect
            id="route-project"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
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
        <Field id="route-model" label="Model alias" hint="The model name clients send.">
          <Input
            id="route-model"
            value={publicModel}
            onChange={(event) => setPublicModel(event.target.value)}
            required
          />
        </Field>
        <Field id="route-capability" label="Capability">
          <NativeSelect
            id="route-capability"
            value={capability}
            onChange={(event) => {
              setCapability(event.target.value as Capability);
              setTargets([]);
            }}
          >
            {CAPABILITIES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </NativeSelect>
        </Field>
        {isReserved(capability) ? (
          <TypographyP className="mt-0 text-sm text-muted-foreground">
            Not available. The gateway answers this path with 501 until an adapter ships.
          </TypographyP>
        ) : null}
        <Field id="route-strategy" label="Strategy">
          <NativeSelect
            id="route-strategy"
            value={strategy}
            onChange={(event) => setStrategy(event.target.value as Strategy)}
          >
            <option value="priority">priority</option>
            <option value="weighted">weighted</option>
          </NativeSelect>
        </Field>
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

        <TypographyH4 className="text-base">Targets</TypographyH4>
        {available.length === 0 ? (
          <EmptyState>No enabled deployment has this capability.</EmptyState>
        ) : null}
        {targets.map((target, index) => (
          <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4" key={index}>
            <Field id={`target-deployment-${index}`} label={`Target ${index + 1} deployment`}>
              <NativeSelect
                id={`target-deployment-${index}`}
                value={target.deployment_id}
                onChange={(event) =>
                  setTargets((current) =>
                    current.map((entry, position) =>
                      position === index ? { ...entry, deployment_id: event.target.value } : entry,
                    ),
                  )
                }
              >
                <option value="">Select a deployment</option>
                {available.map((deployment) => (
                  <option key={deployment.id} value={deployment.id}>
                    {deployment.provider_model}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field id={`target-weight-${index}`} label={`Target ${index + 1} weight`}>
              <Input
                id={`target-weight-${index}`}
                type="number"
                min={0}
                max={1000}
                value={target.weight}
                onChange={(event) =>
                  setTargets((current) =>
                    current.map((entry, position) =>
                      position === index
                        ? { ...entry, weight: Number(event.target.value) }
                        : entry,
                    ),
                  )
                }
              />
            </Field>
            <Button
              type="button"
              onClick={() => setTargets((current) => current.filter((_e, i) => i !== index))}
            >
              Remove target
            </Button>
          </div>
        ))}
        <Button
          type="button"
          onClick={() => setTargets((current) => [...current, { deployment_id: "", weight: 1 }])}
          disabled={targets.length >= 8}
        >
          Add target
        </Button>

        {error ? (
          <FormError>{error}</FormError>
        ) : null}
        <Button type="submit" disabled={!canWrite || putRoute.isPending || targets.length === 0} variant="primary">
          Save route
        </Button>
      </form>
    </section>
  );
}
