//! Usage task. The request path only `try_send`s. It does not open Postgres.
//!
//! Three queues feed it: usage events, `request_metadata` rows, and — only
//! when an org opted in and object storage is configured — request bodies on
//! a separate queue bounded by bytes.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use ih_core::{
    prefer_provider, seal_snapshot, ApplyError, MemoryUsage, Pipeline, RequestMeta, Usage,
    UsageRecord, UsageSource, BODY_QUEUE_BYTES,
};
use postgres::Client;
use serde_json::Value;
use uuid::Uuid;

use crate::metrics::Metrics;
use crate::objects::ObjectStore;
use crate::redact::redact;

enum Msg {
    Event(Box<UsageRecord>, Option<Box<RequestMeta>>),
    Meta(Box<RequestMeta>),
    Drain(std::sync::mpsc::Sender<bool>),
}

/// A body waiting to be redacted, sealed, and uploaded.
pub struct BodyJob {
    pub request_id: Uuid,
    pub created_at_unix: i64,
    pub org_id: Uuid,
    pub body: Bytes,
    pub secrets: Vec<String>,
}

pub struct UsageHub {
    tx: SyncSender<Msg>,
    body_tx: SyncSender<BodyJob>,
    body_bytes: Arc<AtomicUsize>,
    metrics: Arc<Metrics>,
    objects_configured: bool,
    #[allow(dead_code)]
    block: Arc<Mutex<()>>,
}

impl UsageHub {
    pub fn start(
        metrics: Arc<Metrics>,
        master: [u8; 32],
        objects: Option<Arc<ObjectStore>>,
    ) -> Self {
        let (tx, rx) = sync_channel(ih_core::USAGE_CHANNEL);
        let (body_tx, body_rx) = sync_channel(1024);
        let body_bytes = Arc::new(AtomicUsize::new(0));
        let metrics_thread = Arc::clone(&metrics);
        let block = Arc::new(Mutex::new(()));
        let worker_block = Arc::clone(&block);
        std::thread::spawn(move || worker(rx, metrics_thread, master, worker_block));
        let body_metrics = Arc::clone(&metrics);
        let body_accounting = Arc::clone(&body_bytes);
        let objects_configured = objects.is_some();
        std::thread::spawn(move || {
            body_worker(body_rx, body_metrics, master, objects, body_accounting)
        });
        Self {
            tx,
            body_tx,
            body_bytes,
            metrics,
            objects_configured,
            block,
        }
    }

    pub fn try_record(&self, record: UsageRecord, meta: Option<RequestMeta>) {
        let meta = meta.map(Box::new);
        if self
            .tx
            .try_send(Msg::Event(Box::new(record), meta))
            .is_err()
        {
            self.metrics.add_usage_dropped();
        }
    }

    pub fn try_meta(&self, meta: RequestMeta) {
        if self.tx.try_send(Msg::Meta(Box::new(meta))).is_err() {
            self.metrics.add_metadata_dropped();
        }
    }

    /// Enqueue a body. The bound is bytes, not slots. A full queue drops the
    /// body and never fails the client request.
    pub fn try_body(&self, job: BodyJob) {
        let size = job.body.len();
        loop {
            let current = self.body_bytes.load(Ordering::Relaxed);
            if current.saturating_add(size) > BODY_QUEUE_BYTES {
                self.metrics.add_body_dropped();
                return;
            }
            if self
                .body_bytes
                .compare_exchange(current, current + size, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                break;
            }
        }
        if self.body_tx.try_send(job).is_err() {
            self.body_bytes.fetch_sub(size, Ordering::AcqRel);
            self.metrics.add_body_dropped();
        }
    }

    pub fn drain(&self) -> bool {
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(Msg::Drain(tx)).is_err() {
            return false;
        }
        let drained = rx.recv_timeout(Duration::from_secs(30)).unwrap_or(false);
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while self.body_bytes.load(Ordering::Relaxed) > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        drained
    }

    /// False when no object store is configured, which makes the effective
    /// body retention mode `off` whatever the org column says.
    pub fn bodies_enabled(&self) -> bool {
        self.objects_configured
    }

    pub fn body_queue_bytes(&self) -> usize {
        self.body_bytes.load(Ordering::Relaxed)
    }
}

fn worker(rx: Receiver<Msg>, metrics: Arc<Metrics>, master: [u8; 32], block: Arc<Mutex<()>>) {
    let mut pipeline = Pipeline::new(MemoryUsage::new(), master);
    let spill_path = std::env::var("IH_USAGE_SPILL")
        .ok()
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("ih-gateway-usage.spill"));
    pipeline.remember_spill(spill_path);
    let database = std::env::var("IH_DATABASE_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| value.replace("postgresql+psycopg://", "postgresql://"));
    let mut client = None;
    if let Some(url) = &database {
        let _ = replay_spill(url, &mut client, &mut pipeline);
    }
    while let Ok(message) = rx.recv() {
        let _held = block.lock().unwrap_or_else(|err| err.into_inner());
        match message {
            Msg::Event(record, meta) => {
                let mut usage = vec![*record];
                let mut rows = meta.into_iter().map(|row| *row).collect::<Vec<_>>();
                loop {
                    if usage.len() + rows.len() >= 256 {
                        break;
                    }
                    match rx.try_recv() {
                        Ok(Msg::Event(next, next_meta)) => {
                            usage.push(*next);
                            rows.extend(next_meta.into_iter().map(|row| *row));
                        }
                        Ok(Msg::Meta(next)) => rows.push(*next),
                        Ok(Msg::Drain(ack)) => {
                            apply_batch(
                                &database,
                                &mut client,
                                &mut pipeline,
                                &usage,
                                &rows,
                                &metrics,
                            );
                            let _ = ack.send(finish_drain(&database, &mut client, &mut pipeline));
                            usage.clear();
                            rows.clear();
                        }
                        Err(_) => break,
                    }
                }
                if !usage.is_empty() || !rows.is_empty() {
                    apply_batch(
                        &database,
                        &mut client,
                        &mut pipeline,
                        &usage,
                        &rows,
                        &metrics,
                    );
                }
            }
            Msg::Meta(row) => {
                let mut rows = vec![*row];
                while rows.len() < 256 {
                    match rx.try_recv() {
                        Ok(Msg::Meta(next)) => rows.push(*next),
                        Ok(Msg::Event(next, next_meta)) => {
                            apply_batch(
                                &database,
                                &mut client,
                                &mut pipeline,
                                &[*next],
                                &[],
                                &metrics,
                            );
                            rows.extend(next_meta.into_iter().map(|row| *row));
                        }
                        Ok(Msg::Drain(ack)) => {
                            apply_batch(
                                &database,
                                &mut client,
                                &mut pipeline,
                                &[],
                                &rows,
                                &metrics,
                            );
                            let _ = ack.send(finish_drain(&database, &mut client, &mut pipeline));
                            rows.clear();
                        }
                        Err(_) => break,
                    }
                }
                if !rows.is_empty() {
                    apply_batch(&database, &mut client, &mut pipeline, &[], &rows, &metrics);
                }
            }
            Msg::Drain(ack) => {
                let _ = ack.send(finish_drain(&database, &mut client, &mut pipeline));
            }
        }
        metrics.set_usage_spill(pipeline.spilled());
        metrics.set_metadata_spill(pipeline.spilled_meta());
        metrics.set_partition_missing(pipeline.partition_missing());
    }
}

fn body_worker(
    rx: Receiver<BodyJob>,
    metrics: Arc<Metrics>,
    master: [u8; 32],
    objects: Option<Arc<ObjectStore>>,
    accounting: Arc<AtomicUsize>,
) {
    let database = std::env::var("IH_DATABASE_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| value.replace("postgresql+psycopg://", "postgresql://"));
    while let Ok(job) = rx.recv() {
        let size = job.body.len();
        if let Some(store) = &objects {
            let redacted = redact(&job.body, &job.secrets);
            let nonce = nonce_from(Uuid::now_v7());
            let sealed = seal_snapshot(&master, 1, 0, 1, &nonce, &redacted);
            let key = store.key_for(job.org_id, job.created_at_unix, job.request_id);
            match store.put(&key, &sealed) {
                Ok(()) => {
                    if let Some(url) = &database {
                        if set_body_object_key(url, job.request_id, job.created_at_unix, &key)
                            .is_err()
                        {
                            metrics.add_body_dropped();
                        }
                    }
                }
                Err(_) => metrics.add_body_dropped(),
            }
        }
        accounting.fetch_sub(size, Ordering::AcqRel);
    }
}

fn nonce_from(id: Uuid) -> [u8; 12] {
    let bytes = *id.as_bytes();
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&bytes[..12]);
    nonce
}

fn set_body_object_key(
    url: &str,
    request_id: Uuid,
    created_at_unix: i64,
    key: &str,
) -> Result<(), ApplyError> {
    let mut client = Client::connect(url, postgres::NoTls).map_err(|_| ApplyError::Unavailable)?;
    // The upload can finish before the usage task has written the row, so a
    // miss is retried for a short while rather than losing the key.
    for _ in 0..20 {
        let updated = client
            .execute(
                "update request_metadata set body_object_key = $1
                 where request_id = $2
                   and created_at >= $3::text::timestamptz
                   and created_at <= $4::text::timestamptz",
                &[
                    &key,
                    &request_id,
                    &timestamp(created_at_unix.saturating_sub(2)),
                    &timestamp(created_at_unix.saturating_add(2)),
                ],
            )
            .map_err(|_| ApplyError::Unavailable)?;
        if updated > 0 {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(ApplyError::Unavailable)
}

fn finish_drain(
    database: &Option<String>,
    client: &mut Option<Client>,
    pipeline: &mut Pipeline<MemoryUsage>,
) -> bool {
    if let Some(url) = database {
        return replay_spill(url, client, pipeline);
    }
    pipeline.drain(now_unix()).is_ok()
}

fn replay_spill(
    url: &str,
    client: &mut Option<Client>,
    pipeline: &mut Pipeline<MemoryUsage>,
) -> bool {
    let (usage, rows, expired) = pipeline.peek_spill(now_unix());
    if usage.is_empty() && rows.is_empty() {
        pipeline.discard_spill(expired);
        return true;
    }
    match postgres_apply(client, url, &usage, &rows) {
        Ok(_) => {
            pipeline.discard_spill(expired);
            true
        }
        Err(_) => {
            *client = None;
            false
        }
    }
}

fn apply_batch(
    database: &Option<String>,
    client: &mut Option<Client>,
    pipeline: &mut Pipeline<MemoryUsage>,
    usage: &[UsageRecord],
    rows: &[RequestMeta],
    metrics: &Metrics,
) {
    if let Some(url) = database {
        match postgres_apply(client, url, usage, rows) {
            Ok(_) => {
                let _ = replay_spill(url, client, pipeline);
                return;
            }
            Err(err) => {
                *client = None;
                pipeline.store_mut().fail_with(Some(err));
            }
        }
        let _ = pipeline.apply(usage);
        let _ = pipeline.apply_meta(rows);
        pipeline.store_mut().fail_with(None);
        metrics.set_usage_spill(pipeline.spilled());
        metrics.set_partition_missing(pipeline.partition_missing());
        return;
    }
    let _ = pipeline.apply(usage);
    let _ = pipeline.apply_meta(rows);
}

fn postgres_apply(
    cached: &mut Option<Client>,
    url: &str,
    usage: &[UsageRecord],
    rows: &[RequestMeta],
) -> Result<u64, ApplyError> {
    if cached.is_none() {
        *cached = Some(Client::connect(url, postgres::NoTls).map_err(|_| ApplyError::Unavailable)?);
    }
    let client = cached.as_mut().expect("client");
    let mut tx = client.transaction().map_err(|_| ApplyError::Unavailable)?;
    let mut inserted = Vec::new();
    if !usage.is_empty() {
        // A session temp table, not the shared unlogged staging table. Two
        // appliers (replicas, or this task and the control plane) cannot
        // truncate each other's rows. The transaction commits the dedup key
        // only after the event insert and the rollup both succeed.
        tx.batch_execute(
            "create temp table usage_apply_batch (like usage_events including defaults) on commit drop",
        )
        .map_err(|_| ApplyError::Unavailable)?;
        let copy = format!("copy usage_apply_batch ({COLUMNS}) from stdin");
        let mut writer = tx.copy_in(&copy).map_err(|_| ApplyError::Unavailable)?;
        for record in usage {
            let line = copy_line(record);
            std::io::Write::write_all(&mut writer, line.as_bytes())
                .map_err(|_| ApplyError::Unavailable)?;
        }
        writer.finish().map_err(|_| ApplyError::Unavailable)?;
        let fresh = tx
            .query(
                "insert into usage_request_ids (request_id, created_at)
                 select request_id, created_at from usage_apply_batch
                 on conflict (request_id) do nothing
                 returning request_id",
                &[],
            )
            .map_err(|_| ApplyError::Unavailable)?;
        inserted = fresh.iter().map(|row| row.get(0)).collect::<Vec<Uuid>>();
        if !inserted.is_empty() {
            let insert_events = format!(
                "insert into usage_events ({COLUMNS})
                 select {COLUMNS} from usage_apply_batch
                 where request_id = any($1)"
            );
            if let Err(err) = tx.execute(&insert_events, &[&inserted]) {
                if err
                    .to_string()
                    .to_ascii_lowercase()
                    .contains("no partition")
                {
                    return Err(ApplyError::PartitionMissing);
                }
                return Err(ApplyError::Unavailable);
            }
            tx.execute(ROLLUP_SQL, &[&inserted])
                .map_err(|_| ApplyError::Unavailable)?;
        }
    }
    insert_meta(&mut tx, rows)?;
    tx.commit().map_err(|_| ApplyError::Unavailable)?;
    Ok(inserted.len() as u64)
}

fn insert_meta(
    client: &mut impl postgres::GenericClient,
    rows: &[RequestMeta],
) -> Result<(), ApplyError> {
    for row in rows {
        let key = STANDARD
            .decode(row.key_id_b64.as_bytes())
            .unwrap_or_else(|_| vec![0; 16]);
        let created = timestamp(row.created_at_unix);
        let result = client.execute(
            "insert into request_metadata (
               created_at, request_id, org_id, team_id, project_id, key_id, protocol, route,
               public_model, status, http_status, latency_ms, ttfb_ms, stream, error_code,
               body_object_key
             ) values (
               $1::text::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               $15, $16
             ) on conflict (created_at, request_id) do nothing",
            &[
                &created,
                &row.request_id,
                &row.org_id,
                &row.team_id,
                &row.project_id,
                &key,
                &row.protocol,
                &row.route,
                &row.public_model,
                &row.status,
                &row.http_status,
                &row.latency_ms,
                &row.ttfb_ms,
                &row.stream,
                &row.error_code,
                &row.body_object_key,
            ],
        );
        if let Err(err) = result {
            if err
                .to_string()
                .to_ascii_lowercase()
                .contains("no partition")
            {
                return Err(ApplyError::PartitionMissing);
            }
            return Err(ApplyError::Unavailable);
        }
    }
    Ok(())
}

const ROLLUP_SQL: &str = "insert into usage_rollups (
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
where request_id = any($1)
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
    when usage_rollups.cost_micro_usd is null and excluded.cost_micro_usd is null then null
    else coalesce(usage_rollups.cost_micro_usd, 0) + coalesce(excluded.cost_micro_usd, 0)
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
  )";

const COLUMNS: &str = "id, created_at, org_id, team_id, project_id, key_id, request_id, \
public_model, provider_model, deployment_id, capability, status, http_status, usage_source, \
input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micro_usd, \
latency_ms, ttfb_ms, stream, metrics";

fn timestamp(unix: i64) -> String {
    DateTime::<Utc>::from_timestamp(unix, 0)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .format("%Y-%m-%d %H:%M:%S+00")
        .to_string()
}

fn copy_line(record: &UsageRecord) -> String {
    let created = timestamp(record.created_at_unix);
    let key = STANDARD
        .decode(record.key_id_b64.as_bytes())
        .unwrap_or_else(|_| vec![0; 16]);
    let key_hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    let cost = record
        .cost_micro_usd
        .map(|value| value.to_string())
        .unwrap_or_else(|| "\\N".into());
    let metrics = ih_core::event_metrics_json(&record.usage, record.cache_in_input);
    format!(
        "{id}\t{created}\t{org}\t{team}\t{project}\t\\\\x{key_hex}\t{request}\t{model}\t\\N\t\\N\t{capability}\t{status}\t{http}\t{source}\t{input}\t{output}\t{cache_read}\t{cache_write}\t{cost}\t{latency}\t\\N\t{stream}\t{metrics}\n",
        id = Uuid::now_v7(),
        org = record.org_id,
        team = record.team_id,
        project = record.project_id,
        request = record.request_id,
        model = record.public_model,
        capability = record.capability,
        status = record.status,
        http = record.http_status,
        source = if record.usage.source == UsageSource::Provider { "provider" } else { "estimated" },
        input = record.usage.input_tokens,
        output = record.usage.output_tokens,
        cache_read = record.usage.cache_read_tokens,
        cache_write = record.usage.cache_write_tokens,
        latency = record.latency_ms,
        stream = if record.stream { "t" } else { "f" },
    )
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs() as i64
}

pub fn parse_provider_usage(body: &[u8]) -> Option<Usage> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let usage = value.get("usage").or_else(|| {
        value
            .get("message")
            .and_then(|message| message.get("usage"))
    })?;
    let input = number(usage, "input_tokens").or_else(|| number(usage, "prompt_tokens"))?;
    let output = number(usage, "output_tokens")
        .or_else(|| number(usage, "completion_tokens"))
        .unwrap_or(0);
    let cache_read = number(usage, "cache_read_input_tokens").unwrap_or_else(|| {
        usage
            .get("prompt_tokens_details")
            .and_then(|details| number(details, "cached_tokens"))
            .unwrap_or(0)
    });
    let cache_write = number(usage, "cache_creation_input_tokens").unwrap_or(0);
    Some(Usage {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        images: 0,
        pixels: 0,
        seconds: 0,
        pages: 0,
        characters: 0,
        source: UsageSource::Provider,
    })
}

fn number(value: &Value, name: &str) -> Option<u64> {
    value.get(name)?.as_u64()
}

/// The pre-charge reservation, metered when the provider reported nothing.
pub fn estimated_usage(request_bytes: u64, output_estimate: u64) -> Usage {
    Usage {
        input_tokens: request_bytes / 4,
        output_tokens: output_estimate,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        images: 0,
        pixels: 0,
        seconds: 0,
        pages: 0,
        characters: 0,
        source: UsageSource::Estimated,
    }
}

pub fn settle_usage(estimated: Usage, body: &[u8]) -> Usage {
    prefer_provider(estimated, parse_provider_usage(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub() -> UsageHub {
        UsageHub::start(Arc::new(Metrics::new(None)), [0x11; 32], None)
    }

    #[test]
    fn a_blocked_usage_task_does_not_stall_the_sender() {
        let hub = hub();
        let _held = hub.block.lock().unwrap();
        let started = std::time::Instant::now();
        for index in 0..100 {
            hub.try_record(sample(index), None);
        }
        assert!(started.elapsed() < Duration::from_millis(20));
    }

    #[test]
    fn the_body_queue_is_bounded_by_bytes_not_slots() {
        let hub = hub();
        let job = BodyJob {
            request_id: Uuid::from_u128(1),
            created_at_unix: 1_700_000_000,
            org_id: Uuid::nil(),
            body: Bytes::from(vec![b'x'; 1024]),
            secrets: Vec::new(),
        };
        hub.try_body(job);
        let queued = hub.body_queue_bytes();
        assert!(queued == 0 || queued == 1024);
        hub.drain();
        assert_eq!(hub.body_queue_bytes(), 0);
    }

    #[test]
    fn a_body_larger_than_the_queue_is_dropped() {
        let hub = hub();
        hub.try_body(BodyJob {
            request_id: Uuid::from_u128(2),
            created_at_unix: 1_700_000_000,
            org_id: Uuid::nil(),
            body: Bytes::from(vec![b'x'; BODY_QUEUE_BYTES + 1]),
            secrets: Vec::new(),
        });
        assert_eq!(hub.body_queue_bytes(), 0);
    }

    fn sample(index: u64) -> UsageRecord {
        UsageRecord {
            request_id: Uuid::from_u128(index as u128 + 1),
            created_at_unix: 1_700_000_000,
            org_id: Uuid::nil(),
            team_id: Uuid::nil(),
            project_id: Uuid::nil(),
            key_id_b64: String::new(),
            public_model: "fixture-model".into(),
            capability: "text.chat".into(),
            status: "ok".into(),
            http_status: 200,
            usage: settle_usage(
                estimated_usage(4, 256),
                br#"{"usage":{"prompt_tokens":3,"completion_tokens":4}}"#,
            ),
            cost_micro_usd: None,
            latency_ms: 1,
            stream: false,
            cache_in_input: None,
        }
    }
}
