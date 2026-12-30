import { useQueryClient, useQueries } from "@tanstack/react-query";
import { useMemo, useState, type SubmitEvent } from "react";

import { ModelLogo } from "../components/ModelLogo";
import { PageHeader } from "../components/PageHeader";
import { ShowOnceModal } from "../components/ShowOnceModal";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { rest } from "../lib/api/singleton";
import { formatWhen } from "../lib/format";
import { formatUsd, microToUsdInput, usdToMicro } from "../lib/price";
import { queryKeys } from "../lib/query-keys";
import {
  useCreateKeyMutation,
  useDeploymentsQuery,
  useKeysQuery,
  useRevokeKeyMutation,
  useRoutesQuery,
  useScopeCatalogQuery,
  useTeamsWithProjectsQuery,
  useUpdateKeyMutation,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows, allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import type { Budget, KeyMeta, Project } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import { Checkbox } from "../ui-kit/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Combobox, MultiCombobox } from "../ui-kit/components/ui/combobox";
import { Input } from "../ui-kit/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { TypographyInlineCode, TypographyMuted } from "../ui-kit/components/ui/typography";

const ALL_KEYS = "all";

interface ProjectOption {
  project: Project;
  label: string;
}

interface KeyRow {
  key: KeyMeta;
  projectId: string;
  projectLabel: string;
}

function activeCount(rows: KeyMeta[]): number {
  return rows.filter((key) => key.revoked_at === null).length;
}

function spendByKey(
  rows: { key_id: string; bucket_start: string; cost_micro_usd: number | null }[] | undefined,
): Map<string, { month: number; day: number }> | null {
  if (!rows) {
    return null;
  }
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const totals = new Map<string, { month: number; day: number }>();
  for (const row of rows) {
    if (row.cost_micro_usd == null) {
      continue;
    }
    const at = new Date(row.bucket_start);
    if (Number.isNaN(at.getTime()) || at.getUTCFullYear() !== year || at.getUTCMonth() !== month) {
      continue;
    }
    const current = totals.get(row.key_id) ?? { month: 0, day: 0 };
    current.month += row.cost_micro_usd;
    if (at.getUTCDate() === day) {
      current.day += row.cost_micro_usd;
    }
    totals.set(row.key_id, current);
  }
  return totals;
}

function spendText(
  budgets: Budget[] | undefined,
  budgetError: boolean,
  spend: { month: number; day: number } | null,
): string {
  const monthBudget = budgets?.find((budget) => budget.period === "month");
  const dayBudget = budgets?.find((budget) => budget.period === "day");
  const monthSpent = spend ? formatUsd(spend.month) : TEXT.keys.spend.unavailable;
  const daySpent = spend ? formatUsd(spend.day) : TEXT.keys.spend.unavailable;
  if (budgetError) {
    return TEXT.keys.spend.quotaUnavailable(monthSpent);
  }
  if (!monthBudget && !dayBudget) {
    return TEXT.keys.spend.unlimited(monthSpent);
  }
  const parts: string[] = [];
  if (monthBudget) {
    parts.push(TEXT.keys.spend.month(monthSpent, formatUsd(monthBudget.amount_micro_usd)));
  }
  if (dayBudget) {
    parts.push(TEXT.keys.spend.day(daySpent, formatUsd(dayBudget.amount_micro_usd)));
  }
  return parts.join(TEXT.keys.spend.separator);
}

function ModelPicker({
  models,
  selected,
  query,
  loading,
  onQuery,
  onToggle,
}: {
  models: { name: string; hint?: string }[];
  selected: string[];
  query: string;
  loading: boolean;
  onQuery: (value: string) => void;
  onToggle: (name: string) => void;
}) {
  const needle = query.trim().toLowerCase();
  const visible = models.filter((model) => model.name.toLowerCase().includes(needle));
  return (
    <Field
      id="key-model-search"
      label={TEXT.keys.modelPicker.label}
      hint={TEXT.keys.modelPicker.hint}
    >
      <Input
        id="key-model-search"
        value={query}
        placeholder={TEXT.keys.modelPicker.placeholder}
        onChange={(event) => onQuery(event.target.value)}
      />
      <div className="mt-2 max-h-56 overflow-auto rounded-xl border border-border">
        {loading ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">{TEXT.keys.modelPicker.loading}</p>
        ) : null}
        {!loading && models.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">{TEXT.keys.modelPicker.empty}</p>
        ) : null}
        {models.length > 0 && visible.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">{TEXT.keys.modelPicker.noMatch}</p>
        ) : null}
        {visible.map((model) => (
          <label key={model.name} className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-sm last:border-0">
            <Checkbox checked={selected.includes(model.name)} onCheckedChange={() => onToggle(model.name)} />
            <ModelLogo name={model.name} hint={model.hint} />
            <span>{model.name}</span>
          </label>
        ))}
      </div>
    </Field>
  );
}

export function KeysPage() {
  const { me, orgId } = useSession();
  const queryClient = useQueryClient();
  const [projectId, setProjectId] = useState(ALL_KEYS);
  const [issueProjectId, setIssueProjectId] = useState("");
  const [scope, setScope] = useState<"projects" | "teams" | "all">("projects");
  const [pickedProjects, setPickedProjects] = useState<string[]>([]);
  const [pickedTeams, setPickedTeams] = useState<string[]>([]);
  const [environment, setEnvironment] = useState<"" | "development" | "production">("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [modelQuery, setModelQuery] = useState("");
  const [monthlyLimit, setMonthlyLimit] = useState("");
  const [dailyLimit, setDailyLimit] = useState("");
  const [editing, setEditing] = useState<KeyRow | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [issued, setIssued] = useState<string | null>(null);
  const [formBusy, setFormBusy] = useState(false);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const options: ProjectOption[] = (teams.data ?? []).flatMap((entry) =>
    entry.projects.map((project) => ({
      project,
      label: TEXT.keys.projectOption(entry.team.name, project.name),
    })),
  );
  const viewingAll = projectId === ALL_KEYS;
  const selected = options.find((option) => option.project.id === projectId) ?? null;
  const selectedId = selected?.project.id ?? "";

  const keys = queryView(useKeysQuery(viewingAll ? "" : selectedId));
  const catalog = queryView(useScopeCatalogQuery(orgId, viewingAll && options.length > 0));
  const createKey = useCreateKeyMutation(orgId);
  const updateKey = useUpdateKeyMutation(orgId);
  const revokeKey = useRevokeKeyMutation(orgId);
  const routes = queryView(useRoutesQuery(orgId));
  const canDeployments = Boolean(me && orgId && allowsAnyTeam(me, "deployment.read", orgId));
  const deployments = queryView(useDeploymentsQuery(orgId, canDeployments));
  const usage = queryView(useUsageQuery(orgId, ""));

  function canBudgetFor(option: ProjectOption | null): boolean {
    return Boolean(
      me &&
        orgId &&
        option &&
        allows(me, "budget.write", {
          orgId,
          teamId: option.project.team_id,
          environment: option.project.environment,
        }),
    );
  }

  function canCreateFor(option: ProjectOption | null): boolean {
    return Boolean(
      me &&
        orgId &&
        option &&
        allows(me, "key.create", {
          orgId,
          teamId: option.project.team_id,
          environment: option.project.environment,
        }) &&
        (option.project.environment !== "production" ||
          allows(me, "key.create_production", {
            orgId,
            teamId: option.project.team_id,
            environment: option.project.environment,
          })),
    );
  }

  const creatable = options.filter((option) => canCreateFor(option));
  const canCreate = viewingAll ? creatable.length > 0 : canCreateFor(selected);

  const projectRows: KeyRow[] = (keys.data ?? []).map((key) => ({
    key,
    projectId: selectedId,
    projectLabel: selected?.label ?? "",
  }));
  const projectLabels = new Map(options.map((option) => [option.project.id, option.label]));
  const seenKeys = new Set<string>();
  const allRows: KeyRow[] = [];
  for (const entry of catalog.data?.keys ?? []) {
    if (seenKeys.has(entry.key.id)) {
      continue;
    }
    seenKeys.add(entry.key.id);
    const ids = entry.key.project_ids;
    const projectId = ids[0];
    if (!projectId) {
      continue;
    }
    allRows.push({
      key: entry.key,
      projectId,
      projectLabel: ids.map((id) => projectLabels.get(id) ?? id).join(", "),
    });
  }
  const rows = viewingAll ? allRows : projectRows;
  const selectedActive = activeCount(projectRows.map((row) => row.key));
  const projectsWithActiveKeys = new Set(
    allRows.filter((row) => row.key.revoked_at === null).map((row) => row.projectId),
  );
  const projectsWithoutKeys = options.filter((option) => !projectsWithActiveKeys.has(option.project.id));
  const spendTotals = useMemo(() => spendByKey(usage.data?.rows), [usage.data]);
  const budgetQueries = useQueries({
    queries: rows.map((row) => ({
      queryKey: queryKeys.budgets("key", row.key.id),
      queryFn: () => rest.budgets("key", row.key.id),
    })),
  });
  const formProjectId = editing ? editing.projectId : viewingAll ? issueProjectId : selectedId;
  const formOption = options.find((option) => option.project.id === formProjectId) ?? null;
  const scopePool = creatable.filter((option) => {
    if (editing) {
      return option.project.id === editing.projectId;
    }
    if (scope === "teams") {
      return pickedTeams.includes(option.project.team_id);
    }
    if (scope === "all") {
      return true;
    }
    const ids = pickedProjects.length > 0 ? pickedProjects : formProjectId ? [formProjectId] : [];
    return ids.includes(option.project.id);
  });
  const coveredEnvironments = [...new Set(scopePool.map((option) => option.project.environment))];
  const needsEnvironment = !editing && coveredEnvironments.length > 1;
  const covered =
    needsEnvironment && environment !== ""
      ? scopePool.filter((option) => option.project.environment === environment)
      : scopePool;
  const formCanBudget = canBudgetFor(formOption);
  const formCanModels = editing ? canCreateFor(formOption) : true;
  const publishedModels = [
    ...new Set(
      (routes.data ?? [])
        .filter((route) => covered.some((option) => option.project.id === route.project_id))
        .map((route) => route.public_model),
    ),
  ].sort((left, right) => left.localeCompare(right));
  const hintByName = new Map<string, string>();
  for (const route of routes.data ?? []) {
    if (!covered.some((option) => option.project.id === route.project_id)) {
      continue;
    }
    const deployment = (deployments.data ?? []).find(
      (item) => item.id === route.targets[0]?.deployment_id,
    );
    if (deployment && deployment.provider_model !== route.public_model) {
      hintByName.set(route.public_model, deployment.provider_model);
    }
  }
  const modelChoices = [
    ...new Set([...publishedModels, ...selectedModels.filter((name) => !publishedModels.includes(name))]),
  ].map((name) => ({ name, hint: hintByName.get(name) }));

  function closeForm() {
    setAdding(false);
    setEditing(null);
    setFormError(null);
    setName("");
    setExpiresOn("");
    setSelectedModels([]);
    setModelQuery("");
    setMonthlyLimit("");
    setDailyLimit("");
  }

  function openForm() {
    const fallback = viewingAll ? (creatable[0]?.project.id ?? "") : selectedId;
    setEditing(null);
    setIssueProjectId(fallback);
    setScope("projects");
    setPickedProjects(fallback ? [fallback] : []);
    setPickedTeams([]);
    setEnvironment("");
    setSelectedModels([]);
    setModelQuery("");
    setMonthlyLimit("");
    setDailyLimit("");
    setAdding(true);
  }

  function openEdit(row: KeyRow) {
    setAdding(false);
    setEditing(row);
    setSelectedModels(row.key.model_allowlist ?? []);
    setModelQuery("");
    setMonthlyLimit("");
    setDailyLimit("");
    setFormError(null);
    const option = options.find((item) => item.project.id === row.projectId) ?? null;
    if (!canBudgetFor(option)) {
      return;
    }
    void rest
      .budgets("key", row.key.id)
      .then((budgets) => {
        queryClient.setQueryData(queryKeys.budgets("key", row.key.id), budgets);
        const month = budgets.find((budget) => budget.period === "month");
        const day = budgets.find((budget) => budget.period === "day");
        setMonthlyLimit(month ? microToUsdInput(month.amount_micro_usd) : "");
        setDailyLimit(day ? microToUsdInput(day.amount_micro_usd) : "");
      })
      .catch((err) => setFormError(errorMessage(err)));
  }

  async function applySpend(keyId: string, existing: Budget[]) {
    async function applyOne(period: "day" | "month", raw: string) {
      const parsed = usdToMicro(raw);
      if (parsed === "invalid") {
        throw new Error(TEXT.keys.spendLimitInvalid);
      }
      const current = existing.find((budget) => budget.period === period);
      if (parsed == null) {
        if (current) {
          await rest.deleteBudget("key", keyId, period);
        }
        return;
      }
      if (current?.amount_micro_usd === parsed) {
        return;
      }
      await rest.putBudget({
        scope_type: "key",
        scope_id: keyId,
        period,
        amount_micro_usd: parsed,
      });
    }
    await applyOne("month", monthlyLimit);
    await applyOne("day", dailyLimit);
    await queryClient.invalidateQueries({ queryKey: queryKeys.budgets("key", keyId) });
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    const issuing = covered.filter(
      (option) => !needsEnvironment || option.project.environment === environment,
    );
    const targetId = issuing[0]?.project.id ?? "";
    if (!targetId || (needsEnvironment && environment === "")) {
      setFormError(needsEnvironment ? TEXT.keys.dialog.mixedEnvironment : TEXT.keys.createProjectFirst);
      return;
    }
    setFormError(null);
    setFormBusy(true);
    const allowlist = selectedModels.length > 0 ? selectedModels : null;
    createKey.mutate(
      {
        projectId: targetId,
        name,
        expires_at: expiresOn ? new Date(`${expiresOn}T00:00:00Z`).toISOString() : null,
        model_allowlist: allowlist,
        scope,
        projectIds: issuing.map((option) => option.project.id),
        teamIds: pickedTeams,
        environment: environment === "" ? null : environment,
      },
      {
        onSuccess: (created) => {
          void (async () => {
            try {
              if (formCanBudget) {
                await applySpend(created.id, []);
              }
              closeForm();
              setIssued(created.token);
            } catch (err) {
              closeForm();
              setIssued(created.token);
              setPageError(TEXT.keys.issuedBudgetFailed(errorMessage(err)));
            } finally {
              setFormBusy(false);
            }
          })();
        },
        onError: (err) => {
          setFormBusy(false);
          setFormError(errorMessage(err));
        },
      },
    );
  }

  function saveEdit(event: SubmitEvent) {
    event.preventDefault();
    if (!editing) {
      return;
    }
    setFormError(null);
    setFormBusy(true);
    const allowlist = selectedModels.length > 0 ? selectedModels : null;
    const existing =
      queryClient.getQueryData<Budget[]>(queryKeys.budgets("key", editing.key.id)) ?? [];
    void (async () => {
      try {
        if (formCanModels) {
          await updateKey.mutateAsync({
            keyId: editing.key.id,
            projectId: editing.projectId,
            model_allowlist: allowlist,
          });
        }
        if (formCanBudget) {
          await applySpend(editing.key.id, existing);
        }
        closeForm();
      } catch (err) {
        setFormError(errorMessage(err));
      } finally {
        setFormBusy(false);
      }
    })();
  }

  function revoke(row: KeyRow) {
    if (!window.confirm(TEXT.keys.revokeConfirm(row.key.name))) {
      return;
    }
    setPageError(null);
    revokeKey.mutate(
      { keyId: row.key.id, projectId: row.projectId },
      { onError: (err) => setPageError(errorMessage(err)) },
    );
  }

  const listLoading = viewingAll
    ? catalog.loading || (!catalog.error && catalog.data === null)
    : keys.loading || (selectedId !== "" && !keys.error && keys.data === null);
  const listError = viewingAll ? catalog.error : keys.error;
  const reloadList = viewingAll ? catalog.reload : keys.reload;

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={TEXT.keys.header.title} description={TEXT.keys.header.description} />
        {options.length > 0 ? (
          <Button type="button" variant="primary" onClick={openForm} disabled={!canCreate}>
            {TEXT.keys.issueKey}
          </Button>
        ) : null}
      </div>

      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && options.length === 0 ? (
        <EmptyState>{TEXT.keys.createProjectFirst}</EmptyState>
      ) : null}

      {options.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          <Field id="key-project" label={TEXT.keys.projectLabel}>
            <Combobox
              id="key-project"
              options={[
                { value: ALL_KEYS, label: TEXT.keys.allApiKeys },
                ...options.map((option) => ({
                  value: option.project.id,
                  label: option.label,
                })),
              ]}
              value={viewingAll ? ALL_KEYS : selectedId}
              searchPlaceholder={TEXT.common.search}
              emptyMessage={TEXT.common.noMatch}
              onValueChange={setProjectId}
            />
          </Field>
        </div>
      ) : null}

      {options.length > 0 ? (
        <>
          {listLoading ? <Loading rows={2} /> : null}
          {listError ? <ErrorBanner message={listError} onRetry={reloadList} /> : null}
          {!listLoading && !listError && selected ? (
            <TypographyMuted className="mt-0">
              {TEXT.keys.projectKeyStatus(selectedActive)}
            </TypographyMuted>
          ) : null}
          {!listLoading && !listError && viewingAll && projectsWithoutKeys.length > 0 ? (
            <TypographyMuted className="mt-0">
              {TEXT.keys.projectsWithoutKeys(
                projectsWithoutKeys.map((option) => option.label).join(", "),
              )}
            </TypographyMuted>
          ) : null}
          {!listLoading && !listError && viewingAll && projectsWithoutKeys.length === 0 && options.length > 0 ? (
            <TypographyMuted className="mt-0">{TEXT.keys.everyProjectHasKey}</TypographyMuted>
          ) : null}
          {!listLoading && !listError && rows.length === 0 ? (
            <EmptyState>
              {viewingAll ? TEXT.keys.emptyAll : TEXT.keys.emptySelected}
            </EmptyState>
          ) : null}

          {rows.length > 0 ? (
            <Table animated={false}>
              <TableHeader>
                <TableRow>
                  {viewingAll ? <TableHead scope="col">{TEXT.keys.columns.project}</TableHead> : null}
                  <TableHead scope="col">{TEXT.keys.columns.name}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.prefix}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.created}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.expires}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.models}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.spend}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.status}</TableHead>
                  <TableHead scope="col">{TEXT.keys.columns.action}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody animated={false}>
                {rows.map((row, index) => {
                  const budgetQuery = budgetQueries[index];
                  const option = options.find((item) => item.project.id === row.projectId) ?? null;
                  const spend = usage.error ? null : (spendTotals?.get(row.key.id) ?? (spendTotals ? { month: 0, day: 0 } : null));
                  const canEdit =
                    row.key.revoked_at == null && (canCreateFor(option) || canBudgetFor(option));
                  return (
                  <TableRow key={row.key.id}>
                    {viewingAll ? <TableCell>{row.projectLabel}</TableCell> : null}
                    <TableCell className="font-medium">{row.key.name}</TableCell>
                    <TableCell>
                      <TypographyInlineCode>{row.key.prefix}</TypographyInlineCode>
                    </TableCell>
                    <TableCell>{formatWhen(row.key.created_at)}</TableCell>
                    <TableCell>
                      {row.key.expires_at ? formatWhen(row.key.expires_at) : TEXT.keys.never}
                    </TableCell>
                    <TableCell>{TEXT.keys.modelLabel(row.key.model_allowlist)}</TableCell>
                    <TableCell>
                      {spendText(
                        budgetQuery?.data,
                        Boolean(budgetQuery?.isError),
                        spend,
                      )}
                    </TableCell>
                    <TableCell>
                      {row.key.revoked_at
                        ? TEXT.keys.revoked(formatWhen(row.key.revoked_at))
                        : TEXT.keys.active}
                    </TableCell>
                    <TableCell>
                      <div className="flex gap-1">
                        {canEdit ? (
                          <Button type="button" variant="ghost" size="sm" onClick={() => openEdit(row)}>
                            {TEXT.keys.edit}
                          </Button>
                        ) : null}
                        {row.key.revoked_at ? null : (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            onClick={() => revoke(row)}
                          >
                            {TEXT.keys.revoke}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : null}

          {rows.length > 0 ? (
            <TypographyMuted className="mt-0">{TEXT.keys.bearerNote}</TypographyMuted>
          ) : null}
        </>
      ) : null}

      {pageError ? <FormError>{pageError}</FormError> : null}

      <Dialog
        open={adding || editing !== null}
        onOpenChange={(open) => (open ? setAdding(true) : closeForm())}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editing ? TEXT.keys.dialog.editTitle : TEXT.keys.dialog.issueTitle}
            </DialogTitle>
            <DialogDescription>
              {editing
                ? TEXT.keys.dialog.editDescription
                : TEXT.keys.dialog.issueDescription}
            </DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={editing ? saveEdit : create}>
            {editing ? (
              <Field id="key-edit-name" label={TEXT.keys.dialog.nameLabel}>
                <Input id="key-edit-name" value={editing.key.name} disabled />
              </Field>
            ) : null}
            {!editing ? (
              <>
                <Field id="key-scope" label={TEXT.keys.dialog.scopeLabel}>
                  <Combobox
                    id="key-scope"
                    options={[
                      { value: "projects", label: TEXT.keys.dialog.scopeProjects },
                      { value: "teams", label: TEXT.keys.dialog.scopeTeams },
                      { value: "all", label: TEXT.keys.dialog.scopeAll },
                    ]}
                    value={scope}
                    searchPlaceholder={TEXT.common.search}
                    emptyMessage={TEXT.common.noMatch}
                    onValueChange={(next) => {
                      if (next === "projects" || next === "teams" || next === "all") {
                        setScope(next);
                        setSelectedModels([]);
                      }
                    }}
                  />
                </Field>
                {scope === "projects" ? (
                  <Field id="key-projects" label={TEXT.keys.projectLabel} hint={TEXT.keys.dialog.scopeProjectsHint}>
                    <MultiCombobox
                      id="key-projects"
                      options={creatable.map((option) => ({
                        value: option.project.id,
                        label: option.label,
                      }))}
                      values={pickedProjects}
                      placeholder={TEXT.keys.projectLabel}
                      searchPlaceholder={TEXT.common.search}
                      emptyMessage={TEXT.common.noMatch}
                      onValuesChange={(next) => {
                        setPickedProjects(next);
                        setIssueProjectId(next[0] ?? "");
                        setSelectedModels([]);
                      }}
                    />
                  </Field>
                ) : null}
                {scope === "teams" ? (
                  <Field id="key-teams" label={TEXT.keys.dialog.scopeTeams} hint={TEXT.keys.dialog.scopeTeamsHint}>
                    <MultiCombobox
                      id="key-teams"
                      options={(teams.data ?? []).map((entry) => ({
                        value: entry.team.id,
                        label: entry.team.name,
                      }))}
                      values={pickedTeams}
                      placeholder={TEXT.keys.dialog.scopeTeams}
                      searchPlaceholder={TEXT.common.search}
                      emptyMessage={TEXT.common.noMatch}
                      onValuesChange={(next) => {
                        setPickedTeams(next);
                        setSelectedModels([]);
                      }}
                    />
                  </Field>
                ) : null}
                {scope === "all" ? (
                  <TypographyMuted>{TEXT.keys.dialog.scopeAllHint}</TypographyMuted>
                ) : null}
                {needsEnvironment ? (
                  <Field
                    id="key-environment"
                    label={TEXT.keys.dialog.environmentLabel}
                    hint={TEXT.keys.dialog.environmentHint}
                  >
                    <Combobox
                      id="key-environment"
                      options={[
                        { value: "development", label: TEXT.keys.dialog.environmentDevelopment },
                        { value: "production", label: TEXT.keys.dialog.environmentProduction },
                      ]}
                      value={environment}
                      placeholder={TEXT.keys.dialog.environmentLabel}
                      searchPlaceholder={TEXT.common.search}
                      emptyMessage={TEXT.common.noMatch}
                      onValueChange={(next) => {
                        if (next === "development" || next === "production") {
                          setEnvironment(next);
                          setSelectedModels([]);
                        }
                      }}
                    />
                  </Field>
                ) : null}
              </>
            ) : null}
            {editing ? null : (
              <Field
                id="key-name"
                label={TEXT.keys.dialog.nameLabel}
                hint={TEXT.keys.dialog.nameHint}
              >
                <Input
                  id="key-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
            )}
            {editing ? null : (
              <Field
                id="key-expires"
                label={TEXT.keys.dialog.expiresLabel}
                hint={TEXT.keys.dialog.expiresHint}
              >
                <Input
                  id="key-expires"
                  type="date"
                  value={expiresOn}
                  onChange={(event) => setExpiresOn(event.target.value)}
                />
              </Field>
            )}
            {formCanModels ? (
              <ModelPicker
                models={modelChoices}
                selected={selectedModels}
                query={modelQuery}
                loading={routes.loading && routes.data === null}
                onQuery={setModelQuery}
                onToggle={(model) =>
                  setSelectedModels((current) =>
                    current.includes(model) ? current.filter((item) => item !== model) : [...current, model],
                  )
                }
              />
            ) : null}
            {formCanBudget ? (
              <>
                <Field
                  id="key-monthly-limit"
                  label={TEXT.keys.dialog.monthlyLabel}
                  hint={TEXT.keys.dialog.monthlyHint}
                >
                  <Input
                    id="key-monthly-limit"
                    inputMode="decimal"
                    placeholder={TEXT.keys.dialog.monthlyPlaceholder}
                    value={monthlyLimit}
                    onChange={(event) => setMonthlyLimit(event.target.value)}
                  />
                </Field>
                <Field
                  id="key-daily-limit"
                  label={TEXT.keys.dialog.dailyLabel}
                  hint={TEXT.keys.dialog.dailyHint}
                >
                  <Input
                    id="key-daily-limit"
                    inputMode="decimal"
                    placeholder={TEXT.keys.dialog.dailyPlaceholder}
                    value={dailyLimit}
                    onChange={(event) => setDailyLimit(event.target.value)}
                  />
                </Field>
              </>
            ) : null}
            {formError ? <FormError>{formError}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeForm}>
                {TEXT.keys.dialog.cancel}
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={formBusy || createKey.isPending || updateKey.isPending}
              >
                {editing ? TEXT.keys.dialog.save : TEXT.keys.dialog.issue}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {issued ? <ShowOnceModal token={issued} onClose={() => setIssued(null)} /> : null}
    </section>
  );
}
