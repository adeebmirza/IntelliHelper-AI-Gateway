"""Idempotent usage apply. A missing partition is reported, not created."""

import json
import uuid
from datetime import UTC, datetime
from typing import Any, cast

from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError

_COLUMNS = (
    "id, created_at, org_id, team_id, project_id, key_id, request_id, public_model, "
    "provider_model, deployment_id, capability, status, http_status, usage_source, "
    "input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micro_usd, "
    "latency_ms, ttfb_ms, stream, metrics"
)


class PartitionMissing(Exception):
    """Tomorrow's partition is gone. The caller spills metadata."""


def apply_batch(connection: Connection, rows: list[dict]) -> int:
    # Session-local staging. The shared unlogged table lets two appliers
    # truncate each other. Dropping and recreating works for a second batch
    # inside the same transaction.
    connection.execute(text("drop table if exists usage_apply_batch"))
    connection.execute(
        text(
            "create temp table usage_apply_batch "
            "(like usage_events including defaults) on commit drop"
        )
    )
    if not rows:
        return 0
    raw = cast(Any, connection.connection.dbapi_connection)
    with raw.cursor() as cursor, cursor.copy(
        f"COPY usage_apply_batch ({_COLUMNS}) FROM STDIN"
    ) as copy:
        for row in rows:
            copy.write_row(_copy_row(row))
    inserted = connection.execute(
        text(
            """
            insert into usage_request_ids (request_id, created_at)
            select request_id, created_at from usage_apply_batch
            on conflict (request_id) do nothing
            returning request_id
            """
        )
    ).scalars().all()
    if not inserted:
        return 0
    try:
        connection.execute(
            text(
                f"""
                insert into usage_events ({_COLUMNS})
                select {_COLUMNS} from usage_apply_batch
                where request_id = any(:ids)
                """
            ),
            {"ids": inserted},
        )
    except SQLAlchemyError as err:
        if "no partition" in str(err).lower():
            raise PartitionMissing from err
        raise
    connection.execute(
        text(
            """
            insert into usage_rollups (
              bucket_start, org_id, team_id, project_id, key_id, public_model, capability,
              requests, cancelled, errors, input_tokens, output_tokens, cache_read_tokens,
              cache_write_tokens, estimated_requests, cost_micro_usd, latency_ms_sum,
              latency_ms_max, metrics
            )
            select date_trunc('minute', created_at), org_id, team_id, project_id, key_id,
                   public_model, capability,
                   count(*),
                   count(*) filter (where status = 'cancelled'),
                   count(*) filter (where status = 'error'),
                   coalesce(sum(input_tokens), 0),
                   coalesce(sum(output_tokens), 0),
                   coalesce(sum(cache_read_tokens), 0),
                   coalesce(sum(cache_write_tokens), 0),
                   count(*) filter (where usage_source = 'estimated'),
                   sum(cost_micro_usd),
                   coalesce(sum(latency_ms), 0),
                   coalesce(max(latency_ms), 0),
                   jsonb_build_object(
                     'input_tokens', coalesce(sum(input_tokens), 0),
                     'output_tokens', coalesce(sum(output_tokens), 0),
                     'cache_read_tokens', coalesce(sum(cache_read_tokens), 0),
                     'cache_write_tokens', coalesce(sum(cache_write_tokens), 0),
                     'images', coalesce(sum((metrics->>'images')::bigint), 0),
                     'pixels', coalesce(sum((metrics->>'pixels')::bigint), 0),
                     'seconds', coalesce(sum((metrics->>'seconds')::bigint), 0),
                     'pages', coalesce(sum((metrics->>'pages')::bigint), 0),
                     'characters', coalesce(sum((metrics->>'characters')::bigint), 0),
                     'unpriced_requests', count(*) filter (where cost_micro_usd is null),
                     'cache_in_input_requests',
                       count(*) filter (where metrics->>'cache_in_input' = 'true'),
                     'cache_beside_requests',
                       count(*) filter (where metrics->>'cache_in_input' = 'false')
                   )
            from usage_events
            where request_id = any(:ids)
            group by 1, 2, 3, 4, 5, 6, 7
            on conflict (bucket_start, key_id, public_model, capability) do update set
              requests = usage_rollups.requests + excluded.requests,
              cancelled = usage_rollups.cancelled + excluded.cancelled,
              errors = usage_rollups.errors + excluded.errors,
              input_tokens = usage_rollups.input_tokens + excluded.input_tokens,
              output_tokens = usage_rollups.output_tokens + excluded.output_tokens,
              cache_read_tokens = usage_rollups.cache_read_tokens + excluded.cache_read_tokens,
              cache_write_tokens = usage_rollups.cache_write_tokens + excluded.cache_write_tokens,
              estimated_requests = usage_rollups.estimated_requests + excluded.estimated_requests,
              cost_micro_usd = case
                when usage_rollups.cost_micro_usd is null
                 and excluded.cost_micro_usd is null then null
                else coalesce(usage_rollups.cost_micro_usd, 0)
                  + coalesce(excluded.cost_micro_usd, 0)
              end,
              latency_ms_sum = usage_rollups.latency_ms_sum + excluded.latency_ms_sum,
              latency_ms_max = greatest(usage_rollups.latency_ms_max, excluded.latency_ms_max),
              metrics = jsonb_build_object(
                'input_tokens',
                  coalesce((usage_rollups.metrics->>'input_tokens')::bigint, 0)
                  + coalesce((excluded.metrics->>'input_tokens')::bigint, 0),
                'output_tokens',
                  coalesce((usage_rollups.metrics->>'output_tokens')::bigint, 0)
                  + coalesce((excluded.metrics->>'output_tokens')::bigint, 0),
                'cache_read_tokens',
                  coalesce((usage_rollups.metrics->>'cache_read_tokens')::bigint, 0)
                  + coalesce((excluded.metrics->>'cache_read_tokens')::bigint, 0),
                'cache_write_tokens',
                  coalesce((usage_rollups.metrics->>'cache_write_tokens')::bigint, 0)
                  + coalesce((excluded.metrics->>'cache_write_tokens')::bigint, 0),
                'images',
                  coalesce((usage_rollups.metrics->>'images')::bigint, 0)
                  + coalesce((excluded.metrics->>'images')::bigint, 0),
                'pixels',
                  coalesce((usage_rollups.metrics->>'pixels')::bigint, 0)
                  + coalesce((excluded.metrics->>'pixels')::bigint, 0),
                'seconds',
                  coalesce((usage_rollups.metrics->>'seconds')::bigint, 0)
                  + coalesce((excluded.metrics->>'seconds')::bigint, 0),
                'pages',
                  coalesce((usage_rollups.metrics->>'pages')::bigint, 0)
                  + coalesce((excluded.metrics->>'pages')::bigint, 0),
                'characters',
                  coalesce((usage_rollups.metrics->>'characters')::bigint, 0)
                  + coalesce((excluded.metrics->>'characters')::bigint, 0),
                'unpriced_requests',
                  coalesce((usage_rollups.metrics->>'unpriced_requests')::bigint, 0)
                  + coalesce((excluded.metrics->>'unpriced_requests')::bigint, 0),
                'cache_in_input_requests',
                  coalesce((usage_rollups.metrics->>'cache_in_input_requests')::bigint, 0)
                  + coalesce((excluded.metrics->>'cache_in_input_requests')::bigint, 0),
                'cache_beside_requests',
                  coalesce((usage_rollups.metrics->>'cache_beside_requests')::bigint, 0)
                  + coalesce((excluded.metrics->>'cache_beside_requests')::bigint, 0)
              )
            """
        ),
        {"ids": inserted},
    )
    return len(inserted)


def event_row(
    *,
    when: datetime,
    org_id: uuid.UUID,
    team_id: uuid.UUID,
    project_id: uuid.UUID,
    key_id: bytes,
    request_id: uuid.UUID,
    public_model: str,
    input_tokens: int,
    output_tokens: int = 0,
    cost_micro_usd: int | None = 0,
) -> dict:
    metrics = {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
        "images": 0,
        "pixels": 0,
        "seconds": 0,
        "pages": 0,
        "characters": 0,
    }
    return {
        "id": uuid.uuid4(),
        "created_at": when if when.tzinfo else when.replace(tzinfo=UTC),
        "org_id": org_id,
        "team_id": team_id,
        "project_id": project_id,
        "key_id": key_id,
        "request_id": request_id,
        "public_model": public_model,
        "provider_model": None,
        "deployment_id": None,
        "capability": "text.chat",
        "status": "ok",
        "http_status": 200,
        "usage_source": "provider",
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
        "cost_micro_usd": cost_micro_usd,
        "latency_ms": 1,
        "ttfb_ms": 1,
        "stream": False,
        "metrics": metrics,
    }


def _copy_row(row: dict) -> tuple:
    return (
        row["id"],
        row["created_at"],
        row["org_id"],
        row["team_id"],
        row["project_id"],
        row["key_id"],
        row["request_id"],
        row["public_model"],
        row["provider_model"],
        row["deployment_id"],
        row["capability"],
        row["status"],
        row["http_status"],
        row["usage_source"],
        row["input_tokens"],
        row["output_tokens"],
        row["cache_read_tokens"],
        row["cache_write_tokens"],
        row["cost_micro_usd"],
        row["latency_ms"],
        row["ttfb_ms"],
        row["stream"],
        json.dumps(row["metrics"]),
    )
