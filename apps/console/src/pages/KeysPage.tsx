import { useState, type FormEvent } from "react";

import { errorMessage } from "../lib/api/errors";
import {
  useCreateKeyMutation,
  useKeysQuery,
  useRevokeKeyMutation,
  useTeamsWithProjectsQuery,
} from "../lib/query/hooks/resources";
import { queryView } from "../lib/query/view";
import { PageHeader } from "../components/PageHeader";
import { ShowOnceModal } from "../components/ShowOnceModal";
import { EmptyState, ErrorBanner, Field, FormError, Loading } from "../components/States";
import { formatWhen } from "../lib/format";
import { allows } from "../rbac";
import { useSession } from "../session";
import type { Project } from "../types";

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
import { TypographyH3, TypographyMuted } from "../ui-kit/components/ui/typography";

interface ProjectOption {
  project: Project;
  label: string;
}

export function KeysPage() {
  const { me, orgId } = useSession();
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [allowlist, setAllowlist] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<string | null>(null);

  const teams = queryView(useTeamsWithProjectsQuery(orgId));
  const options: ProjectOption[] = (teams.data ?? []).flatMap((entry) =>
    entry.projects.map((project) => ({
      project,
      label: `${entry.team.name} / ${project.name}`,
    })),
  );
  const selected = options.find((option) => option.project.id === projectId) ?? null;

  const keys = queryView(useKeysQuery(projectId));
  const createKey = useCreateKeyMutation(projectId);
  const revokeKey = useRevokeKeyMutation(projectId);

  const canCreate = Boolean(
    me &&
      orgId &&
      selected &&
      allows(me, "key.create", {
        orgId,
        teamId: selected.project.team_id,
        environment: selected.project.environment,
      }) &&
      (selected.project.environment !== "production" ||
        allows(me, "key.create_production", {
          orgId,
          teamId: selected.project.team_id,
          environment: selected.project.environment,
        })),
  );

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!projectId) {
      return;
    }
    setError(null);
    const models = allowlist
      .split(",")
      .map((model) => model.trim())
      .filter((model) => model.length > 0);
    createKey.mutate(
      {
        name,
        expires_at: expiresOn ? new Date(`${expiresOn}T00:00:00Z`).toISOString() : null,
        model_allowlist: models.length > 0 ? models : null,
      },
      {
        onSuccess: (created) => {
          setName("");
          setExpiresOn("");
          setAllowlist("");
          setIssued(created.token);
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  function revoke(keyId: string, name: string) {
    if (!window.confirm(`Revoke “${name}”? Apps using this key will stop immediately.`)) {
      return;
    }
    setError(null);
    revokeKey.mutate(keyId, { onError: (err) => setError(errorMessage(err)) });
  }

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <PageHeader
        title="API keys"
        description="Give each app its own key. The secret is shown once, then only the prefix remains. Send it as a Bearer token to the gateway."
      />
      {teams.loading ? <Loading /> : null}
      {teams.error ? <ErrorBanner message={teams.error} onRetry={teams.reload} /> : null}
      {!teams.loading && !teams.error && options.length === 0 ? (
        <EmptyState>Create a project to issue a key.</EmptyState>
      ) : null}

      {options.length > 0 ? (
        <Field id="key-project" label="Project">
          <NativeSelect
            id="key-project"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">Select a project</option>
            {options.map((option) => (
              <option key={option.project.id} value={option.project.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}

      {projectId ? (
        <>
          <TypographyMuted className="mt-0">
            Calls use Authorization: Bearer and a model name from Routes.
          </TypographyMuted>
          {keys.loading ? <Loading rows={2} /> : null}
          {keys.error ? <ErrorBanner message={keys.error} onRetry={keys.reload} /> : null}
          {!keys.loading && !keys.error && keys.data?.length === 0 ? (
            <EmptyState>No keys yet. Issue one below. Copy it when it appears. It is not shown again.</EmptyState>
          ) : null}
          {keys.data && keys.data.length > 0 ? (
            <Table>
              <TableCaption>Keys in this project</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Name</TableHead>
                  <TableHead scope="col">Prefix</TableHead>
                  <TableHead scope="col">Created</TableHead>
                  <TableHead scope="col">Status</TableHead>
                  <TableHead scope="col">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.data.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell>{key.name}</TableCell>
                    <TableCell>{key.prefix}</TableCell>
                    <TableCell>{formatWhen(key.created_at)}</TableCell>
                    <TableCell>{key.revoked_at ? `Revoked ${formatWhen(key.revoked_at)}` : "Active"}</TableCell>
                    <TableCell>
                      {key.revoked_at ? null : (
                        <Button type="button" variant="destructive" size="sm" onClick={() => revoke(key.id, key.name)}>
                          Revoke
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}

          {canCreate ? (
            <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void create(event)}>
              <TypographyH3 className="text-xl">Issue a key</TypographyH3>
              <TypographyMuted className="mt-0">
                Name it after the app that will use it. Leave the model list empty to allow every routed model.
              </TypographyMuted>
              <Field id="key-name" label="Name">
                <Input
                  id="key-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                />
              </Field>
              <Field id="key-expires" label="Expires on" hint="Optional. UTC date.">
                <Input
                  id="key-expires"
                  type="date"
                  value={expiresOn}
                  onChange={(event) => setExpiresOn(event.target.value)}
                />
              </Field>
              <Field
                id="key-allowlist"
                label="Model allowlist"
                hint="Optional. Comma-separated model names from Routes. Empty means every model."
              >
                <Input
                  id="key-allowlist"
                  value={allowlist}
                  onChange={(event) => setAllowlist(event.target.value)}
                />
              </Field>
              {error ? (
                <FormError>{error}</FormError>
              ) : null}
              <Button type="submit" disabled={createKey.isPending} variant="primary">
                Issue key
              </Button>
            </form>
          ) : null}
        </>
      ) : null}

      {issued ? <ShowOnceModal token={issued} onClose={() => setIssued(null)} /> : null}
    </section>
  );
}
