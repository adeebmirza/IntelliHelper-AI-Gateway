import { useQueryClient, useQueries } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { PageHeader } from "../components/PageHeader";
import { ShowOnceModal } from "../components/ShowOnceModal";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { errorMessage } from "../lib/api/errors";
import { rest } from "../lib/api/singleton";
import { formatWhen } from "../lib/format";
import { formatUsd, microToUsdInput, usdToMicro } from "../lib/price";
import { queryKeys } from "../lib/query-keys";
import {
  useCreateKeyMutation,
  useKeysQuery,
  useRevokeKeyMutation,
  useRoutesQuery,
  useScopeCatalogQuery,
  useTeamsWithProjectsQuery,
  useUpdateKeyMutation,
  useUsageQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { allows } from "../rbac";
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

function projectKeyStatus(count: number): string {
  if (count === 0) {
    return "This project has no API key.";
  }
  if (count === 1) {
    return "This project has an API key.";
  }
  return `This project has ${count} API keys.`;
}

function modelLabel(list: string[] | null): string {
  if (!list || list.length === 0) {
    return "All models";
  }
  if (list.length <= 2) {
    return list.join(", ");
  }
  return `${list.slice(0, 2).join(", ")} +${list.length - 2}`;
}

function spendInPeriod(rows: { key_id: string; bucket_start: string; cost_micro_usd: number | null }[] | undefined, keyId: string) {
  if (!rows) {
    return null;
  }
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  let monthMicro = 0;
  let dayMicro = 0;
  for (const row of rows) {
    if (row.key_id !== keyId || row.cost_micro_usd == null) {
      continue;
    }
    const at = new Date(row.bucket_start);
    if (Number.isNaN(at.getTime()) || at.getUTCFullYear() !== year || at.getUTCMonth() !== month) {
      continue;
    }
    monthMicro += row.cost_micro_usd;
    if (at.getUTCDate() === day) {
      dayMicro += row.cost_micro_usd;
    }
  }
  return { month: monthMicro, day: dayMicro };
}

function spendText(
  budgets: Budget[] | undefined,
  budgetError: boolean,
  spend: { month: number; day: number } | null,
): string {
  const monthBudget = budgets?.find((budget) => budget.period === "month");
  const dayBudget = budgets?.find((budget) => budget.period === "day");
  const monthSpent = spend ? formatUsd(spend.month) : "—";
  const daySpent = spend ? formatUsd(spend.day) : "—";
  if (budgetError) {
    return `${monthSpent} this month · Quota unavailable`;
  }
  if (!monthBudget && !dayBudget) {
    return `${monthSpent} this month · Unlimited`;
  }
  const parts: string[] = [];
  if (monthBudget) {
    parts.push(`${monthSpent} of ${formatUsd(monthBudget.amount_micro_usd)} this month`);
  }
  if (dayBudget) {
    parts.push(`${daySpent} of ${formatUsd(dayBudget.amount_micro_usd)} today`);
  }
  return parts.join(" · ");
}

function ModelPicker({
  models,
  selected,
  query,
  loading,
  onQuery,
  onToggle,
}: {
  models: string[];
  selected: string[];
  query: string;
  loading: boolean;
  onQuery: (value: string) => void;
  onToggle: (name: string) => void;
}) {
  const needle = query.trim().toLowerCase();
  const visible = models.filter((name) => name.toLowerCase().includes(needle));
  return (
    <Field
      id="key-model-search"
      label="Models"
      hint="Search the models published for this project. Leave them unchecked to allow every model."
    >
      <Input
        id="key-model-search"
        value={query}
        placeholder="Search models"
        onChange={(event) => onQuery(event.target.value)}
      />
      <div className="mt-2 max-h-56 overflow-auto rounded-xl border border-border">
        {loading ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">Loading published models.</p>
        ) : null}
        {!loading && models.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">
            No models are published for this project yet. This key can call every model you publish later.
          </p>
        ) : null}
        {models.length > 0 && visible.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground">No model matches that search.</p>
        ) : null}
        {visible.map((name) => (
          <label key={name} className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-sm last:border-0">
            <Checkbox checked={selected.includes(name)} onCheckedChange={() => onToggle(name)} />
            <span>{name}</span>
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

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const options: ProjectOption[] = (teams.data ?? []).flatMap((entry) =>
    entry.projects.map((project) => ({
      project,
      label: `${entry.team.name} / ${project.name}`,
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
  const allRows: KeyRow[] = (catalog.data?.keys ?? []).map((entry) => ({
    key: entry.key,
    projectId: entry.project.id,
    projectLabel:
      options.find((option) => option.project.id === entry.project.id)?.label ?? entry.project.name,
  }));
  const rows = viewingAll ? allRows : projectRows;
  const selectedActive = activeCount(projectRows.map((row) => row.key));
  const projectsWithoutKeys = options.filter((option) => {
    const owned = allRows.filter((row) => row.projectId === option.project.id).map((row) => row.key);
    return activeCount(owned) === 0;
  });
  const budgetQueries = useQueries({
    queries: rows.map((row) => ({
      queryKey: queryKeys.budgets("key", row.key.id),
      queryFn: () => rest.budgets("key", row.key.id),
    })),
  });
  const formProjectId = editing ? editing.projectId : viewingAll ? issueProjectId : selectedId;
  const formOption = options.find((option) => option.project.id === formProjectId) ?? null;
  const formCanBudget = canBudgetFor(formOption);
  const formCanModels = editing ? canCreateFor(formOption) : true;
  const publishedModels = [
    ...new Set(
      (routes.data ?? [])
        .filter((route) => route.project_id === formProjectId)
        .map((route) => route.public_model),
    ),
  ].sort((left, right) => left.localeCompare(right));
  const modelChoices = [
    ...new Set([...publishedModels, ...selectedModels.filter((name) => !publishedModels.includes(name))]),
  ];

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
        throw new Error("Enter a spend limit in dollars, such as 10 or 10.50.");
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

  function create(event: FormEvent) {
    event.preventDefault();
    const targetId = viewingAll ? issueProjectId : selectedId;
    if (!targetId) {
      return;
    }
    setFormError(null);
    const allowlist = selectedModels.length > 0 ? selectedModels : null;
    createKey.mutate(
      {
        projectId: targetId,
        name,
        expires_at: expiresOn ? new Date(`${expiresOn}T00:00:00Z`).toISOString() : null,
        model_allowlist: allowlist,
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
              setPageError(`${errorMessage(err)} The key was issued. The spend limit was not saved.`);
            }
          })();
        },
        onError: (err) => setFormError(errorMessage(err)),
      },
    );
  }

  function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!editing) {
      return;
    }
    setFormError(null);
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
      }
    })();
  }

  function revoke(row: KeyRow) {
    if (!window.confirm(`Revoke “${row.key.name}”? Apps using this key will stop immediately.`)) {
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
        <PageHeader
          title="API keys"
          description="Give each app its own key. The secret is shown once, then only the prefix remains. Send it as a Bearer token to the gateway."
        />
        {options.length > 0 ? (
          <Button type="button" variant="primary" onClick={openForm} disabled={!canCreate}>
            Issue key
          </Button>
        ) : null}
      </div>

      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && options.length === 0 ? (
        <EmptyState>Create a project to issue a key.</EmptyState>
      ) : null}

      {options.length > 0 ? (
        <div className="flex flex-wrap gap-4">
          <Field id="key-project" label="Project">
            <NativeSelect
              id="key-project"
              value={viewingAll ? ALL_KEYS : selectedId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value={ALL_KEYS}>All API keys</option>
              {options.map((option) => (
                <option key={option.project.id} value={option.project.id}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
        </div>
      ) : null}

      {options.length > 0 ? (
        <>
          {listLoading ? <Loading rows={2} /> : null}
          {listError ? <ErrorBanner message={listError} onRetry={reloadList} /> : null}
          {!listLoading && !listError && selected ? (
            <TypographyMuted className="mt-0">{projectKeyStatus(selectedActive)}</TypographyMuted>
          ) : null}
          {!listLoading && !listError && viewingAll && projectsWithoutKeys.length > 0 ? (
            <TypographyMuted className="mt-0">
              No API key: {projectsWithoutKeys.map((option) => option.label).join(", ")}.
            </TypographyMuted>
          ) : null}
          {!listLoading && !listError && viewingAll && projectsWithoutKeys.length === 0 && options.length > 0 ? (
            <TypographyMuted className="mt-0">Every project has an API key.</TypographyMuted>
          ) : null}
          {!listLoading && !listError && rows.length === 0 ? (
            <EmptyState>
              {viewingAll
                ? "No API keys yet. Issue one for the app that will call the gateway."
                : "No keys yet. Issue one for the app that will call the gateway."}
            </EmptyState>
          ) : null}

          {rows.length > 0 ? (
            <Table animated={false}>
              <TableHeader>
                <TableRow>
                  {viewingAll ? <TableHead scope="col">Project</TableHead> : null}
                  <TableHead scope="col">Name</TableHead>
                  <TableHead scope="col">Prefix</TableHead>
                  <TableHead scope="col">Created</TableHead>
                  <TableHead scope="col">Expires</TableHead>
                  <TableHead scope="col">Models</TableHead>
                  <TableHead scope="col">Spend</TableHead>
                  <TableHead scope="col">Status</TableHead>
                  <TableHead scope="col">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody animated={false}>
                {rows.map((row, index) => {
                  const budgetQuery = budgetQueries[index];
                  const option = options.find((item) => item.project.id === row.projectId) ?? null;
                  const spend = spendInPeriod(usage.data?.rows, row.key.id);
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
                    <TableCell>{row.key.expires_at ? formatWhen(row.key.expires_at) : "Never"}</TableCell>
                    <TableCell>{modelLabel(row.key.model_allowlist)}</TableCell>
                    <TableCell>
                      {spendText(
                        budgetQuery?.data,
                        Boolean(budgetQuery?.isError),
                        usage.error ? null : spend,
                      )}
                    </TableCell>
                    <TableCell>
                      {row.key.revoked_at ? `Revoked ${formatWhen(row.key.revoked_at)}` : "Active"}
                    </TableCell>
                    <TableCell>
                      <div className="flex gap-1">
                        {canEdit ? (
                          <Button type="button" variant="ghost" size="sm" onClick={() => openEdit(row)}>
                            Edit
                          </Button>
                        ) : null}
                        {row.key.revoked_at ? null : (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            onClick={() => revoke(row)}
                          >
                            Revoke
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
            <TypographyMuted className="mt-0">
              Calls use Authorization: Bearer and a model name from Routes.
            </TypographyMuted>
          ) : null}
        </>
      ) : null}

      {pageError ? <FormError>{pageError}</FormError> : null}

      <Dialog
        open={adding || editing !== null}
        onOpenChange={(open) => (open ? setAdding(true) : closeForm())}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? "Edit key" : "Issue a key"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Change the models this key can call and its spend limit. The secret stays the same."
                : "Name it after the app that will use it. The secret is shown once, then only the prefix remains."}
            </DialogDescription>
          </DialogHeader>
          <form className="mt-4 flex flex-col gap-4" onSubmit={editing ? saveEdit : create}>
            {editing ? (
              <Field id="key-edit-name" label="Name">
                <Input id="key-edit-name" value={editing.key.name} disabled />
              </Field>
            ) : null}
            {!editing && viewingAll ? (
              <Field id="key-issue-project" label="Project">
                <NativeSelect
                  id="key-issue-project"
                  value={issueProjectId}
                  onChange={(event) => {
                    setIssueProjectId(event.target.value);
                    setSelectedModels([]);
                  }}
                  required
                >
                  {creatable.map((option) => (
                    <option key={option.project.id} value={option.project.id}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            {editing ? null : (
              <Field id="key-name" label="Name" hint="The app that will send this key, such as the mobile app.">
                <Input
                  id="key-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
            )}
            {editing ? null : (
              <Field id="key-expires" label="Expires on" hint="Optional. UTC date.">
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
                  label="Monthly spend limit"
                  hint="USD. Leave empty for no monthly cap. Spend resets on the first day of the month, UTC."
                >
                  <Input
                    id="key-monthly-limit"
                    inputMode="decimal"
                    placeholder="10.00"
                    value={monthlyLimit}
                    onChange={(event) => setMonthlyLimit(event.target.value)}
                  />
                </Field>
                <Field
                  id="key-daily-limit"
                  label="Daily spend limit"
                  hint="USD. Leave empty for no daily cap. Spend resets at 00:00 UTC."
                >
                  <Input
                    id="key-daily-limit"
                    inputMode="decimal"
                    placeholder="2.00"
                    value={dailyLimit}
                    onChange={(event) => setDailyLimit(event.target.value)}
                  />
                </Field>
              </>
            ) : null}
            {formError ? <FormError>{formError}</FormError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeForm}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={createKey.isPending || updateKey.isPending}
              >
                {editing ? "Save" : "Issue key"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {issued ? <ShowOnceModal token={issued} onClose={() => setIssued(null)} /> : null}
    </section>
  );
}
