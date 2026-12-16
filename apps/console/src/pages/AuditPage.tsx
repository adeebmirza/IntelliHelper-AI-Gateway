import { useEffect, useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import type { AuditEvent } from "../types";
import { useAsync } from "../useAsync";

const PAGE_SIZE = 100;

function compactJson(value: Record<string, unknown>): string {
  try {
    return JSON.stringify(value) ?? "{}";
  } catch {
    return "{}";
  }
}

export function AuditPage() {
  const { me, orgId } = useSession();
  const [draftAction, setDraftAction] = useState("");
  const [action, setAction] = useState("");
  const [older, setOlder] = useState<AuditEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "audit.read", orgId));

  const page = useAsync(
    () =>
      orgId && canRead
        ? api.audit(orgId, { limit: PAGE_SIZE, action: action || undefined })
        : Promise.resolve(null),
    [orgId, canRead, action],
  );

  useEffect(() => {
    setOlder([]);
    setNextBefore(page.data?.next_before ?? null);
    setOlderError(null);
  }, [page.data]);

  async function loadOlder() {
    if (!orgId || !nextBefore) {
      return;
    }
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const next = await api.audit(orgId, {
        limit: PAGE_SIZE,
        action: action || undefined,
        before: nextBefore,
      });
      setOlder((current) => [...current, ...next.events]);
      setNextBefore(next.next_before);
    } catch (err) {
      setOlderError(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  }

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setAction(draftAction.trim());
  }

  const rows = [...(page.data?.events ?? []), ...older];

  return (
    <section>
      <h2>Audit</h2>
      {!canRead ? (
        <EmptyState>You do not have permission to read the audit log.</EmptyState>
      ) : (
        <>
          <form onSubmit={applyFilter}>
            <Field
              id="audit-action"
              label="Action"
              hint="Optional. Exact action name, for example key.create."
            >
              <input
                id="audit-action"
                value={draftAction}
                onChange={(event) => setDraftAction(event.target.value)}
              />
            </Field>
            <button type="submit">Apply</button>
            {action ? (
              <button
                type="button"
                onClick={() => {
                  setDraftAction("");
                  setAction("");
                }}
              >
                Clear
              </button>
            ) : null}
          </form>

          {page.loading ? <Loading rows={4} /> : null}
          {page.error ? <ErrorBanner message={page.error} onRetry={page.reload} /> : null}
          {olderError ? (
            <ErrorBanner message={olderError} onRetry={() => void loadOlder()} />
          ) : null}
          {!page.loading && !page.error && rows.length === 0 ? (
            <EmptyState>No events.</EmptyState>
          ) : null}

          {rows.length > 0 ? (
            <div className="table-scroll">
              <table>
                <caption>Control-plane changes in this organization</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Action</th>
                    <th scope="col">Target type</th>
                    <th scope="col">Target id</th>
                    <th scope="col">Actor</th>
                    <th scope="col">IP</th>
                    <th scope="col">Metadata</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((event) => (
                    <tr key={event.id}>
                      <td>{event.created_at}</td>
                      <td>{event.action}</td>
                      <td>{event.target_type}</td>
                      <td>{event.target_id ?? "—"}</td>
                      <td>{event.actor_user_id ?? "—"}</td>
                      <td>{event.ip ?? "—"}</td>
                      <td className="metadata">
                        {event.metadata ? compactJson(event.metadata) : "{}"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {nextBefore ? (
            <button
              type="button"
              className="pager"
              onClick={() => void loadOlder()}
              disabled={loadingOlder}
            >
              {loadingOlder ? "Loading older…" : "Load older"}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
