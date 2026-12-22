import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import {
  useBudgetsQuery,
  useDeleteBudgetMutation,
  usePutBudgetMutation,
  useRateLimitsQuery,
  useScopeCatalogQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { RateLimitForm } from "../components/RateLimitForm";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Period, ScopeType } from "../types";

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
import { TypographyH3, TypographyH4 } from "../ui-kit/components/ui/typography";

interface ScopeOption {
  id: string;
  label: string;
  teamId: string | null;
  environment: string | null;
}

export function LimitsPage() {
  const { me, orgId } = useSession();
  const [scopeType, setScopeType] = useState<ScopeType>("org");
  const [scopeId, setScopeId] = useState("");
  const [period, setPeriod] = useState<Period>("day");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);

  const catalog = queryView(useScopeCatalogQuery(orgId));

  const options: ScopeOption[] = [];
  if (orgId && scopeType === "org") {
    options.push({
      id: orgId,
      label: "This organization",
      teamId: null,
      environment: null,
    });
  }
  for (const team of catalog.data?.teams ?? []) {
    if (scopeType === "team") {
      options.push({ id: team.id, label: team.name, teamId: team.id, environment: null });
    }
  }
  for (const project of catalog.data?.projects ?? []) {
    if (scopeType === "project") {
      options.push({
        id: project.id,
        label: `${project.name} (${project.environment})`,
        teamId: project.team_id,
        environment: project.environment,
      });
    }
  }
  for (const entry of catalog.data?.keys ?? []) {
    if (scopeType === "key") {
      options.push({
        id: entry.key.id,
        label: `${entry.project.name} / ${entry.key.name}`,
        teamId: entry.project.team_id,
        environment: entry.project.environment,
      });
    }
  }

  const active = options.find((option) => option.id === scopeId) ?? options[0] ?? null;
  const activeScopeId = active?.id ?? "";

  const limits = queryView(useRateLimitsQuery(scopeType, activeScopeId));
  const budgets = queryView(useBudgetsQuery(scopeType, activeScopeId));
  const putBudget = usePutBudgetMutation(scopeType, activeScopeId);
  const deleteBudget = useDeleteBudgetMutation(scopeType, activeScopeId);

  const scope = { orgId: orgId ?? "", teamId: active?.teamId, environment: active?.environment };
  const canWriteLimits = Boolean(
    me && orgId && active && allows(me, "rate_limit.write", scope),
  );
  const canWriteBudgets = Boolean(me && orgId && active && allows(me, "budget.write", scope));

  async function saveBudget(event: FormEvent) {
    event.preventDefault();
    if (!activeScopeId) {
      return;
    }
    setError(null);
    putBudget.mutate(
      { period, amount_micro_usd: Number(amount) },
      {
        onSuccess: () => setAmount(""),
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  function removeBudget(target: Period) {
    if (!activeScopeId) {
      return;
    }
    setError(null);
    deleteBudget.mutate(target, { onError: (err) => setError(errorMessage(err)) });
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title="Limits"
        description="Optional caps. With none set, requests and spend are unlimited. A limit applies to the organization, team, project, or key you pick."
      />
      {catalog.loading ? <Loading /> : null}
      {catalog.error ? <ErrorBanner message={catalog.error} onRetry={catalog.reload} /> : null}

      <Field id="limit-scope-type" label="Scope">
        <NativeSelect
          id="limit-scope-type"
          value={scopeType}
          onChange={(event) => {
            setScopeType(event.target.value as ScopeType);
            setScopeId("");
          }}
        >
          <option value="org">Organization</option>
          <option value="team">Team</option>
          <option value="project">Project</option>
          <option value="key">Key</option>
        </NativeSelect>
      </Field>
      {options.length > 0 ? (
        <Field id="limit-scope" label="Target">
          <NativeSelect
            id="limit-scope"
            value={activeScopeId}
            onChange={(event) => setScopeId(event.target.value)}
          >
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : (
        <EmptyState>Nothing to limit at this scope yet.</EmptyState>
      )}

      {activeScopeId ? (
        <>
          <TypographyH3 className="text-xl">Rate limits</TypographyH3>
          {limits.loading ? <Loading rows={2} /> : null}
          {limits.error ? <ErrorBanner message={limits.error} onRetry={limits.reload} /> : null}
          {!limits.loading && !limits.error && limits.data?.length === 0 ? (
            <EmptyState>No limits. This dimension is uncapped.</EmptyState>
          ) : null}
          <RateLimitForm
            scopeType={scopeType}
            scopeId={activeScopeId}
            initial={limits.data?.[0] ?? null}
            canWrite={canWriteLimits}
            onChanged={limits.reload}
          />

          <TypographyH3 className="text-xl">Budgets</TypographyH3>
          {budgets.loading ? <Loading rows={2} /> : null}
          {budgets.error ? <ErrorBanner message={budgets.error} onRetry={budgets.reload} /> : null}
          {!budgets.loading && !budgets.error && budgets.data?.length === 0 ? (
            <EmptyState>No budget. Spend is not capped.</EmptyState>
          ) : null}
          {budgets.data && budgets.data.length > 0 ? (
            <Table>
              <TableCaption>Budgets for this scope</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Period</TableHead>
                  <TableHead scope="col">Amount (micro-USD)</TableHead>
                  <TableHead scope="col">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {budgets.data.map((budget) => (
                  <TableRow key={budget.period}>
                    <TableCell>{budget.period}</TableCell>
                    <TableCell>{budget.amount_micro_usd}</TableCell>
                    <TableCell>
                      {canWriteBudgets ? (
                        <Button
                          type="button"
                          onClick={() => removeBudget(budget.period as Period)}
                        >
                          Delete
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}

          {canWriteBudgets ? (
            <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void saveBudget(event)}>
              <TypographyH4 className="text-base">Set a budget</TypographyH4>
              <Field id="budget-period" label="Period" hint="UTC.">
                <NativeSelect
                  id="budget-period"
                  value={period}
                  onChange={(event) => setPeriod(event.target.value as Period)}
                >
                  <option value="day">day</option>
                  <option value="month">month</option>
                </NativeSelect>
              </Field>
              <Field id="budget-amount" label="Amount (micro-USD)">
                <Input
                  id="budget-amount"
                  type="number"
                  min={0}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  required
                />
              </Field>
              {error ? (
                <FormError>{error}</FormError>
              ) : null}
              <Button type="submit" disabled={putBudget.isPending} variant="primary">
                Save budget
              </Button>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
