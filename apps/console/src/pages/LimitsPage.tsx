import { useState, type SubmitEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import { TEXT } from "../constants";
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
import { formatUsdFromMicro } from "../lib/format";
import { usdToMicro } from "../lib/price";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Period, ScopeType } from "../types";

import { Button } from "../ui-kit/components/ui/button";
import { Combobox } from "../ui-kit/components/ui/combobox";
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
  const canReadOrg = Boolean(
    me &&
      orgId &&
      (allows(me, "rate_limit.read", { orgId }) || allows(me, "budget.read", { orgId })),
  );
  const [scopeType, setScopeType] = useState<ScopeType>(canReadOrg ? "org" : "team");
  const [scopeId, setScopeId] = useState("");
  const [period, setPeriod] = useState<Period>("day");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);

  const catalog = queryView(useScopeCatalogQuery(orgId));

  const options: ScopeOption[] = [];
  if (orgId && scopeType === "org") {
    options.push({
      id: orgId,
      label: TEXT.limits.thisOrganization,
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
        label: TEXT.limits.projectOption(project.name, project.environment),
        teamId: project.team_id,
        environment: project.environment,
      });
    }
  }
  for (const entry of catalog.data?.keys ?? []) {
    if (scopeType === "key") {
      options.push({
        id: entry.key.id,
        label: TEXT.limits.keyOption(entry.project.name, entry.key.name),
        teamId: entry.project.team_id,
        environment: entry.project.environment,
      });
    }
  }

  const active = options.find((option) => option.id === scopeId) ?? options[0] ?? null;
  const activeScopeId = active?.id ?? "";
  const scope = { orgId: orgId ?? "", teamId: active?.teamId, environment: active?.environment };
  const canReadLimits = Boolean(me && orgId && active && allows(me, "rate_limit.read", scope));
  const canReadBudgets = Boolean(me && orgId && active && allows(me, "budget.read", scope));
  const canWriteLimits = Boolean(me && orgId && active && allows(me, "rate_limit.write", scope));
  const canWriteBudgets = Boolean(me && orgId && active && allows(me, "budget.write", scope));

  const limits = queryView(useRateLimitsQuery(scopeType, activeScopeId, canReadLimits));
  const budgets = queryView(useBudgetsQuery(scopeType, activeScopeId, canReadBudgets));
  const putBudget = usePutBudgetMutation(scopeType, activeScopeId);
  const deleteBudget = useDeleteBudgetMutation(scopeType, activeScopeId);

  async function saveBudget(event: SubmitEvent) {
    event.preventDefault();
    if (!activeScopeId) {
      return;
    }
    const parsed = usdToMicro(amount);
    if (parsed === "invalid" || parsed == null) {
      setError(TEXT.limits.amountInvalid);
      return;
    }
    setError(null);
    putBudget.mutate(
      { period, amount_micro_usd: parsed },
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
    if (!window.confirm(TEXT.limits.deleteConfirm(target))) {
      return;
    }
    setError(null);
    deleteBudget.mutate(target, { onError: (err) => setError(errorMessage(err)) });
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader title={TEXT.limits.header.title} description={TEXT.limits.header.description} />
      {catalog.loading ? <Loading /> : null}
      {catalog.error ? <ErrorBanner message={catalog.error} onRetry={catalog.reload} /> : null}

      <Field id="limit-scope-type" label={TEXT.limits.scopeLabel}>
        <NativeSelect
          id="limit-scope-type"
          value={scopeType}
          onChange={(event) => {
            setScopeType(event.target.value as ScopeType);
            setScopeId("");
          }}
        >
          {canReadOrg ? <option value="org">{TEXT.limits.scopeOptions.org}</option> : null}
          <option value="team">{TEXT.limits.scopeOptions.team}</option>
          <option value="project">{TEXT.limits.scopeOptions.project}</option>
          <option value="key">{TEXT.limits.scopeOptions.key}</option>
        </NativeSelect>
      </Field>
      {options.length > 0 ? (
        <Field id="limit-scope" label={TEXT.limits.targetLabel}>
          <Combobox
            id="limit-scope"
            options={options.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
            value={activeScopeId}
            searchPlaceholder={TEXT.common.search}
            emptyMessage={TEXT.common.noMatch}
            onValueChange={setScopeId}
          />
        </Field>
      ) : (
        <EmptyState>{TEXT.limits.emptyScope}</EmptyState>
      )}

      {active && !canReadLimits && !canReadBudgets ? (
        <EmptyState>{TEXT.limits.restricted}</EmptyState>
      ) : null}

      {activeScopeId && canReadLimits ? (
        <>
          <TypographyH3 className="text-xl">{TEXT.limits.rateLimitsTitle}</TypographyH3>
          {limits.loading ? <Loading rows={2} /> : null}
          {limits.error ? <ErrorBanner message={limits.error} onRetry={limits.reload} /> : null}
          {!limits.loading && !limits.error && limits.data?.length === 0 ? (
            <EmptyState>{TEXT.limits.emptyRateLimits}</EmptyState>
          ) : null}
          <RateLimitForm
            scopeType={scopeType}
            scopeId={activeScopeId}
            initial={limits.data?.[0] ?? null}
            canWrite={canWriteLimits}
            onChanged={limits.reload}
          />
        </>
      ) : null}

      {activeScopeId && canReadBudgets ? (
        <>
          <TypographyH3 className="text-xl">{TEXT.limits.budgetsTitle}</TypographyH3>
          {budgets.loading ? <Loading rows={2} /> : null}
          {budgets.error ? <ErrorBanner message={budgets.error} onRetry={budgets.reload} /> : null}
          {!budgets.loading && !budgets.error && budgets.data?.length === 0 ? (
            <EmptyState>{TEXT.limits.emptyBudgets}</EmptyState>
          ) : null}
          {budgets.data && budgets.data.length > 0 ? (
            <Table>
              <TableCaption>{TEXT.limits.budgetsCaption}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{TEXT.limits.columns.period}</TableHead>
                  <TableHead scope="col">{TEXT.limits.columns.amount}</TableHead>
                  <TableHead scope="col">{TEXT.limits.columns.action}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {budgets.data.map((budget) => (
                  <TableRow key={budget.period}>
                    <TableCell>{budget.period}</TableCell>
                    <TableCell>{formatUsdFromMicro(budget.amount_micro_usd)}</TableCell>
                    <TableCell>
                      {canWriteBudgets ? (
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          onClick={() => removeBudget(budget.period as Period)}
                        >
                          {TEXT.limits.delete}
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
              <TypographyH4 className="text-base">{TEXT.limits.setBudget}</TypographyH4>
              <Field id="budget-period" label={TEXT.limits.periodLabel} hint={TEXT.limits.periodHint}>
                <NativeSelect
                  id="budget-period"
                  value={period}
                  onChange={(event) => setPeriod(event.target.value as Period)}
                >
                  <option value="day">{TEXT.limits.periodOptions.day}</option>
                  <option value="month">{TEXT.limits.periodOptions.month}</option>
                </NativeSelect>
              </Field>
              <Field id="budget-amount" label={TEXT.limits.amountLabel} hint={TEXT.limits.amountHint}>
                <Input
                  id="budget-amount"
                  inputMode="decimal"
                  placeholder={TEXT.limits.amountPlaceholder}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  required
                />
              </Field>
              {error ? (
                <FormError>{error}</FormError>
              ) : null}
              <Button type="submit" disabled={putBudget.isPending} variant="primary">
                {TEXT.limits.saveBudget}
              </Button>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
