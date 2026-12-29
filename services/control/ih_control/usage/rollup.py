"""Replace the open minute and the previous hour from usage_events.

The insert covers only those windows, so a second run does not add them again.
Daily rows are rebuilt from the minute buckets.
"""

from datetime import UTC, date, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.engine import Connection

_REPLACE = """
delete from usage_rollups
where bucket_start = date_trunc('minute', :now)
   or (
     bucket_start >= date_trunc('hour', :now) - interval '1 hour'
     and bucket_start < date_trunc('hour', :now)
   );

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
         'cache_in_input_requests', count(*) filter (where metrics->>'cache_in_input' = 'true'),
         'cache_beside_requests', count(*) filter (where metrics->>'cache_in_input' = 'false')
       )
from usage_events
where (
    created_at >= date_trunc('minute', :now)
    and created_at < date_trunc('minute', :now) + interval '1 minute'
  ) or (
    created_at >= date_trunc('hour', :now) - interval '1 hour'
    and created_at < date_trunc('hour', :now)
  )
group by 1, 2, 3, 4, 5, 6, 7
"""

_DAILY = """
delete from usage_rollups_daily where bucket_start = :day;

insert into usage_rollups_daily (
  bucket_start, org_id, team_id, project_id, key_id, public_model, capability,
  requests, cancelled, errors, input_tokens, output_tokens, cache_read_tokens,
  cache_write_tokens, estimated_requests, cost_micro_usd, latency_ms_sum,
  latency_ms_max, metrics
)
select :day, org_id, team_id, project_id, key_id, public_model, capability,
       sum(requests), sum(cancelled), sum(errors), sum(input_tokens), sum(output_tokens),
       sum(cache_read_tokens), sum(cache_write_tokens), sum(estimated_requests),
       sum(cost_micro_usd), sum(latency_ms_sum), max(latency_ms_max),
       jsonb_build_object(
         'input_tokens', sum(input_tokens),
         'output_tokens', sum(output_tokens),
         'cache_read_tokens', sum(cache_read_tokens),
         'cache_write_tokens', sum(cache_write_tokens),
         'images', coalesce(sum((metrics->>'images')::bigint), 0),
         'pixels', coalesce(sum((metrics->>'pixels')::bigint), 0),
         'seconds', coalesce(sum((metrics->>'seconds')::bigint), 0),
         'pages', coalesce(sum((metrics->>'pages')::bigint), 0),
         'characters', coalesce(sum((metrics->>'characters')::bigint), 0),
         'unpriced_requests', coalesce(sum((metrics->>'unpriced_requests')::bigint), 0),
         'cache_in_input_requests', coalesce(sum((metrics->>'cache_in_input_requests')::bigint), 0),
         'cache_beside_requests', coalesce(sum((metrics->>'cache_beside_requests')::bigint), 0)
       )
from usage_rollups
where bucket_start >= :start and bucket_start < :end
group by org_id, team_id, project_id, key_id, public_model, capability
"""


def replace_open_windows(connection: Connection, now: datetime) -> None:
    for statement in _REPLACE.split(";"):
        if statement.strip():
            connection.execute(text(statement), {"now": now})


def materialize_day(connection: Connection, day: date) -> None:
    start = datetime(day.year, day.month, day.day, tzinfo=UTC)
    end = start + timedelta(days=1)
    for statement in _DAILY.split(";"):
        if statement.strip():
            connection.execute(text(statement), {"day": day, "start": start, "end": end})
