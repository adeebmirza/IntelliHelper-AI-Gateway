import { useEffect, useState, type FormEvent } from "react";

import { api, errorMessage } from "../api";
import type { RateLimit, ScopeType } from "../types";
import { Field } from "./States";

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
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setRpm(initial?.rpm != null ? String(initial.rpm) : "");
    setTpm(initial?.tpm != null ? String(initial.tpm) : "");
    setMaxConcurrent(initial?.max_concurrent != null ? String(initial.max_concurrent) : "");
    setError(null);
  }, [initial, scopeType, scopeId]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await api.putRateLimit({
        scope_type: scopeType,
        scope_id: scopeId,
        rpm: parseLimit(rpm),
        tpm: parseLimit(tpm),
        max_concurrent: parseLimit(maxConcurrent),
      });
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function remove() {
    setSubmitting(true);
    setError(null);
    try {
      await api.deleteRateLimit(scopeType, scopeId);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)}>
      <Field id="limit-rpm" label="Requests per minute" hint="Leave empty for no cap.">
        <input
          id="limit-rpm"
          type="number"
          min={1}
          value={rpm}
          onChange={(event) => setRpm(event.target.value)}
        />
      </Field>
      <Field id="limit-tpm" label="Tokens per minute" hint="Leave empty for no cap.">
        <input
          id="limit-tpm"
          type="number"
          min={1}
          value={tpm}
          onChange={(event) => setTpm(event.target.value)}
        />
      </Field>
      <Field
        id="limit-concurrent"
        label="Max concurrent (per gateway process)"
        hint="Leave empty for no cap."
      >
        <input
          id="limit-concurrent"
          type="number"
          min={1}
          value={maxConcurrent}
          onChange={(event) => setMaxConcurrent(event.target.value)}
        />
      </Field>
      {error ? (
        <p className="state error" role="alert">
          {error}
        </p>
      ) : null}
      <button type="submit" disabled={!canWrite || submitting}>
        Save limits
      </button>
      {initial ? (
        <button type="button" onClick={() => void remove()} disabled={!canWrite || submitting}>
          Delete limits
        </button>
      ) : null}
    </form>
  );
}
