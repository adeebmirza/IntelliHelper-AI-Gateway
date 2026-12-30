import { useState, type SubmitEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { capabilityLabel } from "../lib/labels";
import {
  useDeleteProjectMutation,
  useDeleteRouteMutation,
  useDeploymentsQuery,
  usePutRouteMutation,
  useRoutesQuery,
  useTeamsWithProjectsQuery,
  useUpdateProjectMutation,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows, canWritePolicy } from "../rbac";
import { useSession } from "../session";
import {
  CAPABILITIES,
  asCapability,
  isReserved,
  type Capability,
  type Deployment,
  type Route,
} from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui-kit/components/ui/card";
import { Combobox } from "../ui-kit/components/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Input } from "../ui-kit/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { Textarea } from "../ui-kit/components/ui/textarea";

function environmentLabel(environment: string): string {
  return environment === "production"
    ? TEXT.projects.environmentProductionShort
    : TEXT.projects.environmentDevelopmentShort;
}

function sameName(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function callNameOf(deployment: Deployment): string {
  const alias = deployment.alias?.trim() ?? "";
  return alias || deployment.provider_model.trim();
}

function legalCallName(value: string): boolean {
  if (!value || value.length > 200) {
    return false;
  }
  return ![...value].some((char) => char.charCodeAt(0) < 32 || "/\\?#%".includes(char));
}

function nameBlocked(name: string, deploymentId: string, routes: Route[], deployments: Deployment[]): boolean {
  if (deployments.some((item) => item.id !== deploymentId && item.alias && sameName(item.alias, name))) {
    return true;
  }
  return routes.some((route) => {
    if (!sameName(route.public_model, name)) {
      return false;
    }
    return !(route.targets.length === 1 && route.targets[0]?.deployment_id === deploymentId);
  });
}

function allowlistEntries(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function answerLabel(route: Route, deployments: Map<string, Deployment>): string {
  if (route.targets.length === 0) {
    return TEXT.projects.missingModel;
  }
  return route.targets
    .map((target) => {
      const deployment = deployments.get(target.deployment_id);
      if (!deployment) {
        return TEXT.projects.missingModel;
      }
      const name = callNameOf(deployment);
      return name === deployment.provider_model ? name : `${name} · ${deployment.provider_model}`;
    })
    .join(route.strategy === "weighted" ? ", " : TEXT.routes.sequentialSeparator);
}

export function ProjectDetailPage() {
  const { projectId = "" } = useParams();
  const navigate = useNavigate();
  const { me, orgId } = useSession();
  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const found = (teams.data ?? [])
    .flatMap((entry) => entry.projects.map((project) => ({ team: entry.team, project })))
    .find((entry) => entry.project.id === projectId);
  const project = found?.project;
  const team = found?.team;

  const canReadModels = Boolean(
    me &&
      orgId &&
      project &&
      allows(me, "deployment.read", { orgId, teamId: project.team_id, environment: project.environment }),
  );
  const canReadRoutes = Boolean(
    me &&
      orgId &&
      project &&
      allows(me, "policy.read", { orgId, teamId: project.team_id, environment: project.environment }),
  );
  const deployments = queryView(useDeploymentsQuery(orgId, canReadModels));
  const routes = queryView(useRoutesQuery(orgId, canReadRoutes));
  const updateProject = useUpdateProjectMutation(orgId);
  const deleteProject = useDeleteProjectMutation(orgId);
  const putRoute = usePutRouteMutation(orgId);
  const deleteRoute = useDeleteRouteMutation(orgId);

  const [draftId, setDraftId] = useState("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [allowlist, setAllowlist] = useState("");
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [modelId, setModelId] = useState("");

  if (project && draftId !== project.id) {
    setDraftId(project.id);
    setName(project.name);
    setSlug(project.slug);
    setAllowlist(project.ip_allowlist.join("\n"));
    setSettingsError(null);
  }

  const canEdit = Boolean(
    me && orgId && project && allows(me, "project.update", { orgId, teamId: project.team_id }),
  );
  const canDelete = Boolean(
    me && orgId && project && allows(me, "project.delete", { orgId, teamId: project.team_id }),
  );
  const canWriteModels = Boolean(
    me && orgId && project && canWritePolicy(me, orgId, project.team_id, project.environment),
  );
  const canCreateModel = Boolean(me && orgId && allows(me, "deployment.write", { orgId }));

  const projectRoutes = (routes.data ?? [])
    .filter((route) => route.project_id === projectId)
    .sort((left, right) => left.public_model.localeCompare(right.public_model));
  const deploymentList = deployments.data ?? [];
  const deploymentById = new Map(deploymentList.map((item) => [item.id, item]));
  const publishable = deploymentList.filter((deployment) => {
    if (
      !deployment.enabled ||
      isReserved(deployment.capability) ||
      !(CAPABILITIES as readonly string[]).includes(deployment.capability)
    ) {
      return false;
    }
    const callName = callNameOf(deployment);
    if (!legalCallName(callName)) {
      return false;
    }
    if (projectRoutes.some((route) => sameName(route.public_model, callName))) {
      return false;
    }
    return !nameBlocked(callName, deployment.id, routes.data ?? [], deploymentList);
  });

  function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (!project) {
      return;
    }
    setSettingsError(null);
    updateProject.mutate(
      {
        projectId: project.id,
        name,
        slug,
        ip_allowlist: allowlistEntries(allowlist),
      },
      { onError: (err) => setSettingsError(errorMessage(err)) },
    );
  }

  function removeProject() {
    if (!project || !window.confirm(TEXT.projects.deleteConfirm(project.name))) {
      return;
    }
    setSettingsError(null);
    deleteProject.mutate(project.id, {
      onSuccess: () => navigate("/projects"),
      onError: (err) => setSettingsError(errorMessage(err)),
    });
  }

  function openAdd() {
    setModelError(null);
    setModelId("");
    setAdding(true);
  }

  function addModel(event: SubmitEvent) {
    event.preventDefault();
    const deployment = publishable.find((item) => item.id === modelId);
    if (!project || !deployment) {
      return;
    }
    const capability = asCapability(deployment.capability) as Capability;
    setModelError(null);
    putRoute.mutate(
      {
        projectId: project.id,
        model: callNameOf(deployment),
        policy: {
          capability,
          strategy: "priority",
          max_attempts: 2,
          per_try_timeout_ms: 30_000,
          total_timeout_ms: 60_000,
          targets: [{ position: 0, deployment_id: deployment.id, weight: 1 }],
        },
      },
      {
        onSuccess: () => setAdding(false),
        onError: (err) => setModelError(errorMessage(err)),
      },
    );
  }

  function removeModel(route: Route) {
    const prompt =
      route.targets.length > 1
        ? TEXT.projects.removeBackupConfirm(route.public_model)
        : TEXT.projects.removeConfirm(route.public_model);
    if (!project || !window.confirm(prompt)) {
      return;
    }
    setModelError(null);
    deleteRoute.mutate(
      { projectId: project.id, model: route.public_model },
      { onError: (err) => setModelError(errorMessage(err)) },
    );
  }

  if (teams.loading) {
    return <Loading />;
  }
  if (teams.error) {
    return <ErrorBanner message={teams.error} onRetry={teams.reload} />;
  }
  if (!project || !team) {
    return (
      <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <Button asChild variant="outline" size="sm" className="self-start">
          <Link to="/projects">{TEXT.projects.back}</Link>
        </Button>
        <EmptyState>{TEXT.projects.missing}</EmptyState>
      </section>
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-3">
          <Button asChild variant="outline" size="sm" className="self-start">
            <Link to="/projects">{TEXT.projects.back}</Link>
          </Button>
          <PageHeader
            title={project.name}
            description={TEXT.projects.detailDescription(team.name, environmentLabel(project.environment))}
          />
        </div>
        <Button asChild variant="outline">
          <Link to={`/teams/${team.id}`}>{team.name}</Link>
        </Button>
      </div>

      <Card variant="outline" animated={false}>
        <CardHeader>
          <CardTitle className="text-base">{TEXT.projects.settingsTitle}</CardTitle>
          <CardDescription>{TEXT.projects.settingsDescription}</CardDescription>
        </CardHeader>
        <CardContent>
          {canEdit ? (
            <form className="flex max-w-xl flex-col gap-4" onSubmit={saveSettings}>
              <Field id="project-settings-name" label={TEXT.projects.dialog.nameLabel}>
                <Input id="project-settings-name" value={name} onChange={(event) => setName(event.target.value)} required />
              </Field>
              <Field id="project-settings-slug" label={TEXT.projects.dialog.slugLabel} hint={TEXT.projects.dialog.slugHint}>
                <Input id="project-settings-slug" value={slug} onChange={(event) => setSlug(event.target.value)} required />
              </Field>
              <Field id="project-environment-fixed" label={TEXT.projects.dialog.environmentLabel}>
                <Input id="project-environment-fixed" value={environmentLabel(project.environment)} readOnly />
              </Field>
              <Field id="project-allowlist" label={TEXT.projects.allowlistLabel} hint={TEXT.projects.allowlistHint}>
                <Textarea
                  id="project-allowlist"
                  value={allowlist}
                  onChange={(event) => setAllowlist(event.target.value)}
                  rows={4}
                />
              </Field>
              {settingsError ? <FormError>{settingsError}</FormError> : null}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary" disabled={updateProject.isPending}>
                  {TEXT.projects.save}
                </Button>
                {canDelete ? (
                  <Button type="button" variant="destructive" disabled={deleteProject.isPending} onClick={removeProject}>
                    {TEXT.projects.delete}
                  </Button>
                ) : null}
              </div>
            </form>
          ) : (
            <dl className="grid max-w-xl gap-3 text-sm">
              <div>
                <dt className="text-muted-foreground">{TEXT.projects.dialog.nameLabel}</dt>
                <dd>{project.name}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{TEXT.projects.dialog.slugLabel}</dt>
                <dd>{project.slug}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{TEXT.projects.dialog.environmentLabel}</dt>
                <dd>{environmentLabel(project.environment)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{TEXT.projects.allowlistLabel}</dt>
                <dd className="whitespace-pre-wrap">
                  {project.ip_allowlist.length > 0 ? project.ip_allowlist.join("\n") : TEXT.projects.allowlistOpen}
                </dd>
              </div>
            </dl>
          )}
        </CardContent>
      </Card>

      <Card variant="outline" animated={false} className="overflow-visible">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1.5">
            <CardTitle className="text-base">{TEXT.projects.modelsTitle}</CardTitle>
            <CardDescription>
              {canWriteModels ? TEXT.projects.modelsDescription : TEXT.projects.modelsReadOnly}
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to={`/routes?project=${project.id}`}>{TEXT.projects.routeLink}</Link>
            </Button>
            {canCreateModel ? (
              <Button asChild variant="outline" size="sm">
                <Link to="/models/new">{TEXT.projects.createModel}</Link>
              </Button>
            ) : null}
            {canWriteModels ? (
              <Button type="button" size="sm" variant="primary" onClick={openAdd}>
                {TEXT.projects.addModel}
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {routes.loading ? <Loading rows={2} /> : null}
          {routes.error ? <ErrorBanner message={routes.error} onRetry={routes.reload} /> : null}
          {modelError && !adding ? <FormError>{modelError}</FormError> : null}
          {!routes.loading && !routes.error && projectRoutes.length === 0 ? (
            <EmptyState>{TEXT.projects.modelsEmpty}</EmptyState>
          ) : null}
          {projectRoutes.length > 0 ? (
            <Table animated={false}>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{TEXT.models.columns.yourName}</TableHead>
                  <TableHead scope="col">{TEXT.models.columns.usedFor}</TableHead>
                  <TableHead scope="col">{TEXT.projects.answersWith}</TableHead>
                  {canWriteModels || canCreateModel ? (
                    <TableHead scope="col">{TEXT.models.columns.actions}</TableHead>
                  ) : null}
                </TableRow>
              </TableHeader>
              <TableBody animated={false}>
                {projectRoutes.map((route) => {
                  const only = route.targets.length === 1 ? route.targets[0]?.deployment_id : undefined;
                  return (
                    <TableRow key={route.public_model}>
                      <TableCell className="font-medium">{route.public_model}</TableCell>
                      <TableCell>{capabilityLabel(route.capability)}</TableCell>
                      <TableCell>
                        {canReadModels ? answerLabel(route, deploymentById) : TEXT.common.dash}
                      </TableCell>
                      {canWriteModels || canCreateModel ? (
                        <TableCell>
                          <div className="flex flex-wrap gap-2">
                            {canCreateModel && only ? (
                              <Button asChild variant="outline" size="sm">
                                <Link to={`/models/${only}/edit`}>{TEXT.projects.editModel}</Link>
                              </Button>
                            ) : null}
                            {canWriteModels ? (
                              <Button
                                type="button"
                                variant="destructive"
                                size="sm"
                                disabled={deleteRoute.isPending}
                                onClick={() => removeModel(route)}
                              >
                                {TEXT.projects.removeModel}
                              </Button>
                            ) : null}
                          </div>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : null}
        </CardContent>
      </Card>

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{TEXT.projects.addDialog.title}</DialogTitle>
            <DialogDescription>{TEXT.projects.addDialog.description}</DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={addModel}>
            <Field id="project-add-model" label={TEXT.projects.addDialog.modelLabel}>
              <Combobox
                id="project-add-model"
                options={publishable.map((deployment) => {
                  const callName = callNameOf(deployment);
                  return {
                    value: deployment.id,
                    label:
                      callName === deployment.provider_model
                        ? callName
                        : `${callName} · ${deployment.provider_model}`,
                    description: capabilityLabel(deployment.capability),
                    keywords: [deployment.provider_model, callName],
                  };
                })}
                value={modelId}
                placeholder={TEXT.projects.addDialog.selectModel}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.projects.addDialog.empty}
                onValueChange={setModelId}
              />
            </Field>
            {modelError ? <FormError>{modelError}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAdding(false)}>
                {TEXT.projects.addDialog.cancel}
              </Button>
              <Button type="submit" variant="primary" disabled={putRoute.isPending || !modelId}>
                {TEXT.projects.addDialog.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
