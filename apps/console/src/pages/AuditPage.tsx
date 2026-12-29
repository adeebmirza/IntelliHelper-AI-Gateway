import { useState, type SubmitEvent } from "react";

import { useAuditQuery } from "../lib/query/hooks/resources";
import { infiniteView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { EmptyState, ErrorBanner, Field, Loading } from "../components/States";
import { TEXT } from "../constants";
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
    return JSON.stringify(value) ?? TEXT.common.emptyJson;
  } catch {
    return TEXT.common.emptyJson;
  }
}

export function AuditPage() {
  const { me, orgId } = useSession();
  const [draftAction, setDraftAction] = useState("");
  const [action, setAction] = useState("");

  const canRead = Boolean(me && orgId && allowsAnyTeam(me, "audit.read", orgId));
  const page = infiniteView(useAuditQuery(orgId, action, canRead));

  function applyFilter(event: SubmitEvent) {
    event.preventDefault();
    setAction(draftAction.trim());
  }

  const rows = page.data?.pages.flatMap((entry) => entry.events) ?? [];

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader title={TEXT.audit.header.title} description={TEXT.audit.header.description} />
      {!canRead ? (
        <EmptyState>{TEXT.audit.noPermission}</EmptyState>
      ) : (
        <>
          <form className="flex max-w-xl flex-col gap-4" onSubmit={applyFilter}>
            <Field
              id="audit-action"
              label={TEXT.audit.actionLabel}
              hint={TEXT.audit.actionHint}
            >
              <Input
                id="audit-action"
                value={draftAction}
                onChange={(event) => setDraftAction(event.target.value)}
              />
            </Field>
            <Button type="submit" variant="primary">{TEXT.audit.apply}</Button>
            {action ? (
              <Button
                type="button"
                onClick={() => {
                  setDraftAction("");
                  setAction("");
                }}
              >
                {TEXT.audit.clear}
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
              <EmptyState>{TEXT.audit.empty}</EmptyState>
              <TypographyMuted className="mt-0">{TEXT.audit.emptyHint}</TypographyMuted>
            </>
          ) : null}

          {rows.length > 0 ? (
            <div className="w-full">
              <Table>
                <TableCaption>{TEXT.audit.caption}</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{TEXT.audit.columns.time}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.action}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.targetType}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.targetId}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.actor}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.ip}</TableHead>
                    <TableHead scope="col">{TEXT.audit.columns.metadata}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((event) => (
                    <TableRow key={event.id}>
                      <TableCell>{formatWhen(event.created_at)}</TableCell>
                      <TableCell>{event.action}</TableCell>
                      <TableCell>{event.target_type}</TableCell>
                      <TableCell>{event.target_id ?? TEXT.common.dash}</TableCell>
                      <TableCell>{event.actor_user_id ?? TEXT.common.dash}</TableCell>
                      <TableCell>{event.ip ?? TEXT.common.dash}</TableCell>
                      <TableCell className="max-w-xs break-all font-mono text-xs">
                        {event.metadata ? compactJson(event.metadata) : TEXT.common.emptyJson}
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
              {page.loadingOlder ? TEXT.audit.loadingOlder : TEXT.audit.loadOlder}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
