import { useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { RateLimitForm } from "../components/RateLimitForm";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { loadScopeCatalog } from "../data";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Period, ScopeType } from "../types";
import { useAsync } from "../useAsync";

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
  const [submitting, setSubmitting] = useState(false);

  const catalog = useAsync(
    () => (orgId ? loadScopeCatalog(orgId) : Promise.resolve({ teams: [], projects: [], keys: [] })),
    [orgId],
  );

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

  const limits = useAsync(
    () =>
      activeScopeId ? api.rateLimits(scopeType, activeScopeId) : Promise.resolve([]),
    [scopeType, activeScopeId],
  );
  const budgets = useAsync(
    () => (activeScopeId ? api.budgets(scopeType, activeScopeId) : Promise.resolve([])),
    [scopeType, activeScopeId],
  );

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
    setSubmitting(true);
    setError(null);
    try {
      await api.putBudget({
        scope_type: scopeType,
        scope_id: activeScopeId,
        period,
        amount_micro_usd: Number(amount),
      });
      setAmount("");
      budgets.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function removeBudget(target: Period) {
    if (!activeScopeId) {
      return;
    }
    setError(null);
    try {
      await api.deleteBudget(scopeType, activeScopeId, target);
      budgets.reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section>
      <h2>Limits</h2>
      {catalog.loading ? <Loading /> : null}
      {catalog.error ? <ErrorBanner message={catalog.error} onRetry={catalog.reload} /> : null}

      <Field id="limit-scope-type" label="Scope">
        <select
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
        </select>
      </Field>
      {options.length > 0 ? (
        <Field id="limit-scope" label="Target">
          <select
            id="limit-scope"
            value={activeScopeId}
            onChange={(event) => setScopeId(event.target.value)}
          >
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <EmptyState>Nothing to limit at this scope yet.</EmptyState>
      )}

      {activeScopeId ? (
        <>
          <h3>Rate limits</h3>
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

          <h3>Budgets</h3>
          {budgets.loading ? <Loading rows={2} /> : null}
          {budgets.error ? <ErrorBanner message={budgets.error} onRetry={budgets.reload} /> : null}
          {!budgets.loading && !budgets.error && budgets.data?.length === 0 ? (
            <EmptyState>No budget. Spend is not capped.</EmptyState>
          ) : null}
          {budgets.data && budgets.data.length > 0 ? (
            <table>
              <caption>Budgets for this scope</caption>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">Amount (micro-USD)</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {budgets.data.map((budget) => (
                  <tr key={budget.period}>
                    <td>{budget.period}</td>
                    <td>{budget.amount_micro_usd}</td>
                    <td>
                      {canWriteBudgets ? (
                        <button
                          type="button"
                          onClick={() => void removeBudget(budget.period as Period)}
                        >
                          Delete
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}

          {canWriteBudgets ? (
            <form onSubmit={(event) => void saveBudget(event)}>
              <h4>Set a budget</h4>
              <Field id="budget-period" label="Period" hint="UTC.">
                <select
                  id="budget-period"
                  value={period}
                  onChange={(event) => setPeriod(event.target.value as Period)}
                >
                  <option value="day">day</option>
                  <option value="month">month</option>
                </select>
              </Field>
              <Field id="budget-amount" label="Amount (micro-USD)">
                <input
                  id="budget-amount"
                  type="number"
                  min={0}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  required
                />
              </Field>
              {error ? (
                <p className="state error" role="alert">
                  {error}
                </p>
              ) : null}
              <button type="submit" disabled={submitting}>
                Save budget
              </button>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
