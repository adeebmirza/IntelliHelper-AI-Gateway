import { useState, type FormEvent } from "react";

import { useAuditQuery } from "../lib/query/hooks/resources";
import { infiniteView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { formatWhen } from "../lib/format";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

import { Button } from "../ui-kit/components/ui/button";
import { Input } from "../ui-kit/components/ui/input";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui-kit/components/ui/table";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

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

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "audit.read", orgId));
  const page = infiniteView(useAuditQuery(orgId, action, canRead));

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setAction(draftAction.trim());
  }

  const rows = page.data?.pages.flatMap((entry) => entry.events) ?? [];

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title="Audit"
        description="Who changed keys, routes, providers, and limits. This is configuration history, not model traffic."
      />
      {!canRead ? (
        <EmptyState>You do not have permission to read the audit log.</EmptyState>
      ) : (
        <>
          <form className="flex max-w-xl flex-col gap-4" onSubmit={applyFilter}>
            <Field
              id="audit-action"
              label="Action"
              hint="Optional. Exact action name, for example key.create."
            >
              <Input
                id="audit-action"
                value={draftAction}
                onChange={(event) => setDraftAction(event.target.value)}
              />
            </Field>
            <Button type="submit" variant="primary">Apply</Button>
            {action ? (
              <Button
                type="button"
                onClick={() => {
                  setDraftAction("");
                  setAction("");
                }}
              >
                Clear
              </Button>
            ) : null}
          </form>

          {page.loading ? <Loading rows={4} /> : null}
          {page.error ? <ErrorBanner message={page.error} onRetry={page.reload} /> : null}
          {page.olderError ? (
            <ErrorBanner message={page.olderError} onRetry={page.loadOlder} />
          ) : null}
          {!page.loading && !page.error && rows.length === 0 ? (
            <>
              <EmptyState>No events.</EmptyState>
              <TypographyMuted className="mt-0">
                Creating a key, route, or provider writes a row here.
              </TypographyMuted>
            </>
          ) : null}

          {rows.length > 0 ? (
            <div className="w-full">
              <Table>
                <TableCaption>Control-plane changes in this organization</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Time</TableHead>
                    <TableHead scope="col">Action</TableHead>
                    <TableHead scope="col">Target type</TableHead>
                    <TableHead scope="col">Target id</TableHead>
                    <TableHead scope="col">Actor</TableHead>
                    <TableHead scope="col">IP</TableHead>
                    <TableHead scope="col">Metadata</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((event) => (
                    <TableRow key={event.id}>
                      <TableCell>{formatWhen(event.created_at)}</TableCell>
                      <TableCell>{event.action}</TableCell>
                      <TableCell>{event.target_type}</TableCell>
                      <TableCell>{event.target_id ?? "—"}</TableCell>
                      <TableCell>{event.actor_user_id ?? "—"}</TableCell>
                      <TableCell>{event.ip ?? "—"}</TableCell>
                      <TableCell className="max-w-xs break-all font-mono text-xs">
                        {event.metadata ? compactJson(event.metadata) : "{}"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}

          {page.hasOlder ? (
            <Button
              type="button"
              variant="outline" size="sm"
              onClick={page.loadOlder}
              disabled={page.loadingOlder}
            >
              {page.loadingOlder ? "Loading older…" : "Load older"}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
