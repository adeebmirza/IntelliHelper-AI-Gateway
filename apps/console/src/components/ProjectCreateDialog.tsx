import { useEffect, useState, type SubmitEvent } from "react";

import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { useCreateProjectMutation } from "../lib/query/hooks/resources";
import { useSession } from "../session";
import type { Environment } from "../types";
import { Button } from "../ui-kit/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui-kit/components/ui/dialog";
import { Combobox } from "../ui-kit/components/ui/combobox";
import { Input } from "../ui-kit/components/ui/input";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
import { Field, FormError } from "./States";

export function ProjectCreateDialog({
  open,
  teams,
  teamId,
  onOpenChange,
}: {
  open: boolean;
  teams: { id: string; name: string }[];
  teamId: string;
  onOpenChange: (open: boolean) => void;
}) {
  const { orgId } = useSession();
  const createProject = useCreateProjectMutation(orgId);
  const lockedTeam = teams.length === 1 ? (teams[0]?.id ?? "") : teamId;
  const [chosenTeam, setChosenTeam] = useState(lockedTeam);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [environment, setEnvironment] = useState<Environment>("development");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setChosenTeam(lockedTeam);
    setName("");
    setSlug("");
    setEnvironment("development");
    setError(null);
  }, [open, lockedTeam]);

  function close() {
    onOpenChange(false);
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    if (!chosenTeam) {
      return;
    }
    setError(null);
    createProject.mutate(
      { teamId: chosenTeam, name, slug, environment },
      {
        onSuccess: close,
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{TEXT.projects.dialog.title}</DialogTitle>
          <DialogDescription>{TEXT.projects.dialog.description}</DialogDescription>
        </DialogHeader>
        <form className="mt-4 flex flex-col gap-4" onSubmit={create}>
          {lockedTeam ? null : (
            <Field id="project-create-team" label={TEXT.projects.dialog.teamLabel}>
              <Combobox
                id="project-create-team"
                options={teams.map((team) => ({ value: team.id, label: team.name }))}
                value={chosenTeam}
                placeholder={TEXT.projects.dialog.selectTeam}
                searchPlaceholder={TEXT.common.search}
                emptyMessage={TEXT.common.noMatch}
                onValueChange={setChosenTeam}
              />
            </Field>
          )}
          <Field id="project-name" label={TEXT.projects.dialog.nameLabel}>
            <Input id="project-name" value={name} onChange={(event) => setName(event.target.value)} required />
          </Field>
          <Field id="project-slug" label={TEXT.projects.dialog.slugLabel} hint={TEXT.projects.dialog.slugHint}>
            <Input id="project-slug" value={slug} onChange={(event) => setSlug(event.target.value)} required />
          </Field>
          <Field
            id="project-environment"
            label={TEXT.projects.dialog.environmentLabel}
            hint={TEXT.projects.dialog.environmentHint}
          >
            <NativeSelect
              id="project-environment"
              value={environment}
              onChange={(event) => setEnvironment(event.target.value as Environment)}
            >
              <option value="development">{TEXT.projects.dialog.environmentDevelopment}</option>
              <option value="production">{TEXT.projects.dialog.environmentProduction}</option>
            </NativeSelect>
          </Field>
          {error ? <FormError>{error}</FormError> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              {TEXT.projects.dialog.cancel}
            </Button>
            <Button type="submit" variant="primary" disabled={createProject.isPending || !chosenTeam}>
              {TEXT.projects.dialog.save}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
