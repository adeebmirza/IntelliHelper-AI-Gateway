import { useEffect, useState, type FormEvent } from "react";

import { TEXT } from "../constants";
import { errorMessage } from "../lib/api/errors";
import { useDeleteRateLimitMutation, usePutRateLimitMutation } from "../lib/query/hooks/resources";
import type { RateLimit, ScopeType } from "../types";
import { Field, FormError } from "./States";

import { Button } from "../ui-kit/components/ui/button";
import { Input } from "../ui-kit/components/ui/input";

function parseLimit(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function RateLimitForm({
  scopeType,
  scopeId,
  initial,
  canWrite,
  onChanged,
}: {
  scopeType: ScopeType;
  scopeId: string;
  initial: RateLimit | null;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const [rpm, setRpm] = useState("");
  const [tpm, setTpm] = useState("");
  const [maxConcurrent, setMaxConcurrent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const putRateLimit = usePutRateLimitMutation(scopeType, scopeId);
  const deleteRateLimit = useDeleteRateLimitMutation(scopeType, scopeId);
  const submitting = putRateLimit.isPending || deleteRateLimit.isPending;

  useEffect(() => {
    setRpm(initial?.rpm != null ? String(initial.rpm) : "");
    setTpm(initial?.tpm != null ? String(initial.tpm) : "");
    setMaxConcurrent(initial?.max_concurrent != null ? String(initial.max_concurrent) : "");
    setError(null);
  }, [initial, scopeType, scopeId]);

  function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    putRateLimit.mutate(
      {
        scope_type: scopeType,
        scope_id: scopeId,
        rpm: parseLimit(rpm),
        tpm: parseLimit(tpm),
        max_concurrent: parseLimit(maxConcurrent),
      },
      {
        onSuccess: () => onChanged(),
        onError: (err) => setError(errorMessage(err)),
      },
    );
  }

  function remove() {
    setError(null);
    deleteRateLimit.mutate(undefined, {
      onSuccess: () => onChanged(),
      onError: (err) => setError(errorMessage(err)),
    });
  }

  return (
    <form className="flex max-w-xl flex-col gap-4" onSubmit={(event) => void save(event)}>
      <Field id="limit-rpm" label={TEXT.rateLimit.rpmLabel} hint={TEXT.rateLimit.noCapHint}>
        <Input
          id="limit-rpm"
          type="number"
          min={1}
          value={rpm}
          onChange={(event) => setRpm(event.target.value)}
        />
      </Field>
      <Field id="limit-tpm" label={TEXT.rateLimit.tpmLabel} hint={TEXT.rateLimit.noCapHint}>
        <Input
          id="limit-tpm"
          type="number"
          min={1}
          value={tpm}
          onChange={(event) => setTpm(event.target.value)}
        />
      </Field>
      <Field
        id="limit-concurrent"
        label={TEXT.rateLimit.concurrentLabel}
        hint={TEXT.rateLimit.noCapHint}
      >
        <Input
          id="limit-concurrent"
          type="number"
          min={1}
          value={maxConcurrent}
          onChange={(event) => setMaxConcurrent(event.target.value)}
        />
      </Field>
      {error ? (
        <FormError>{error}</FormError>
      ) : null}
      <Button type="submit" disabled={!canWrite || submitting} variant="primary">
        {TEXT.rateLimit.save}
      </Button>
      {initial ? (
        <Button type="button" onClick={remove} disabled={!canWrite || submitting}>
          {TEXT.rateLimit.delete}
        </Button>
      ) : null}
    </form>
  );
}
