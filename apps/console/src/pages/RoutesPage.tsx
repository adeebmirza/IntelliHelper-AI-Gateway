import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadTeamsWithProjects } from "../data";
import { allows } from "../rbac";
import { useSession } from "../session";
import { CAPABILITIES, isReserved, type Capability, type Route, type Strategy } from "../types";
import { useAsync } from "../useAsync";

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
  const [submitting, setSubmitting] = useState(false);

  const teams = useAsync(
    () => (orgId ? loadTeamsWithProjects(orgId) : Promise.resolve([])),
    [orgId],
  );
  const routes = useAsync(() => (orgId ? api.routes(orgId) : Promise.resolve([])), [orgId]);
  const deployments = useAsync(
    () => (orgId ? api.deployments(orgId) : Promise.resolve([])),
    [orgId],
  );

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
    setSubmitting(true);
    setError(null);
    try {
      await api.putRoute(projectId, publicModel, {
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
      });
      routes.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section>
      <h2>Routes</h2>
      {routes.loading ? <Loading /> : null}
      {routes.error ? <ErrorBanner message={routes.error} onRetry={routes.reload} /> : null}
      {!routes.loading && !routes.error && routes.data?.length === 0 ? (
        <EmptyState>No routes. Requests will 404.</EmptyState>
      ) : null}
      {routes.data && routes.data.length > 0 ? (
        <table>
          <caption>Route policies</caption>
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Model alias</th>
              <th scope="col">Capability</th>
              <th scope="col">Strategy</th>
              <th scope="col">Targets</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {routes.data.map((route) => (
              <tr key={`${route.project_id}/${route.public_model}`}>
                <td>{projectNames.get(route.project_id) ?? route.project_id}</td>
                <td>{route.public_model}</td>
                <td>
                  {route.capability}
                  {isReserved(route.capability) ? <span> not available</span> : null}
                </td>
                <td>{route.strategy}</td>
                <td>{route.targets.length}</td>
                <td>
                  <button type="button" onClick={() => edit(route)}>
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      <form onSubmit={(event) => void save(event)}>
        <h3>Route editor</h3>
        <p>Saving replaces the whole policy for this project and model alias.</p>
        <Field id="route-project" label="Project">
          <select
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
          </select>
        </Field>
        <Field id="route-model" label="Model alias" hint="The model name clients send.">
          <input
            id="route-model"
            value={publicModel}
            onChange={(event) => setPublicModel(event.target.value)}
            required
          />
        </Field>
        <Field id="route-capability" label="Capability">
          <select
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
          </select>
        </Field>
        {isReserved(capability) ? (
          <p className="state">
            Not available. The gateway answers this path with 501 until an adapter ships.
          </p>
        ) : null}
        <Field id="route-strategy" label="Strategy">
          <select
            id="route-strategy"
            value={strategy}
            onChange={(event) => setStrategy(event.target.value as Strategy)}
          >
            <option value="priority">priority</option>
            <option value="weighted">weighted</option>
          </select>
        </Field>
        <Field id="route-attempts" label="Max attempts" hint="Between 1 and 3.">
          <input
            id="route-attempts"
            type="number"
            min={1}
            max={3}
            value={maxAttempts}
            onChange={(event) => setMaxAttempts(Number(event.target.value))}
          />
        </Field>
        <Field id="route-per-try" label="Per-try timeout (ms)">
          <input
            id="route-per-try"
            type="number"
            min={1}
            value={perTryTimeoutMs}
            onChange={(event) => setPerTryTimeoutMs(Number(event.target.value))}
          />
        </Field>
        <Field id="route-total" label="Total timeout (ms)">
          <input
            id="route-total"
            type="number"
            min={1}
            value={totalTimeoutMs}
            onChange={(event) => setTotalTimeoutMs(Number(event.target.value))}
          />
        </Field>

        <h4>Targets</h4>
        {available.length === 0 ? (
          <EmptyState>No enabled deployment has this capability.</EmptyState>
        ) : null}
        {targets.map((target, index) => (
          <div className="target" key={index}>
            <Field id={`target-deployment-${index}`} label={`Target ${index + 1} deployment`}>
              <select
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
              </select>
            </Field>
            <Field id={`target-weight-${index}`} label={`Target ${index + 1} weight`}>
              <input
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
            <button
              type="button"
              onClick={() => setTargets((current) => current.filter((_e, i) => i !== index))}
            >
              Remove target
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setTargets((current) => [...current, { deployment_id: "", weight: 1 }])}
          disabled={targets.length >= 8}
        >
          Add target
        </button>

        {error ? (
          <p className="state error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={!canWrite || submitting || targets.length === 0}>
          Save route
        </button>
      </form>
    </section>
  );
}
