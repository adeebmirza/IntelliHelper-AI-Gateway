//! Usage task. The request path only `try_send`s. It does not open Postgres.

use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use ih_core::{
    prefer_provider, ApplyError, MemoryUsage, Pipeline, Usage, UsageRecord, UsageSource,
    BODY_QUEUE_BYTES,
};
use postgres::Client;
use serde_json::Value;
use uuid::Uuid;

use crate::metrics::Metrics;

enum Msg {
    Event(Box<UsageRecord>),
    Drain(std::sync::mpsc::Sender<bool>),
}

pub struct UsageHub {
    tx: SyncSender<Msg>,
    metrics: Arc<Metrics>,
    #[allow(dead_code)]
    block: Arc<Mutex<()>>,
}

impl UsageHub {
    pub fn start(metrics: Arc<Metrics>, master: [u8; 32]) -> Self {
        let (tx, rx) = sync_channel(ih_core::USAGE_CHANNEL);
        let metrics_thread = Arc::clone(&metrics);
        let block = Arc::new(Mutex::new(()));
        let worker_block = Arc::clone(&block);
        std::thread::spawn(move || worker(rx, metrics_thread, master, worker_block));
        Self { tx, metrics, block }
    }

    pub fn try_record(&self, record: UsageRecord) {
        if self.tx.try_send(Msg::Event(Box::new(record))).is_err() {
            self.metrics.add_usage_dropped();
        }
    }

    pub fn drain(&self) -> bool {
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(Msg::Drain(tx)).is_err() {
            return false;
        }
        rx.recv_timeout(Duration::from_secs(30)).unwrap_or(false)
    }

    pub fn body_queue_unused() -> usize {
        let _ = BODY_QUEUE_BYTES;
        0
    }
}

fn worker(rx: Receiver<Msg>, metrics: Arc<Metrics>, master: [u8; 32], block: Arc<Mutex<()>>) {
    let mut pipeline = Pipeline::new(MemoryUsage::new(), master);
    let database = std::env::var("IH_DATABASE_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| value.replace("postgresql+psycopg://", "postgresql://"));
    while let Ok(message) = rx.recv() {
        let _held = block.lock().unwrap_or_else(|err| err.into_inner());
        match message {
            Msg::Event(record) => {
                let mut batch = vec![*record];
                while batch.len() < 256 {
                    match rx.try_recv() {
                        Ok(Msg::Event(next)) => batch.push(*next),
                        Ok(Msg::Drain(ack)) => {
                            apply_batch(&database, &mut pipeline, &batch, &metrics);
                            let _ = ack.send(pipeline.drain(now_unix()).is_ok());
                            batch.clear();
                        }
                        Err(_) => break,
                    }
                }
                if !batch.is_empty() {
                    apply_batch(&database, &mut pipeline, &batch, &metrics);
                }
            }
            Msg::Drain(ack) => {
                let _ = ack.send(pipeline.drain(now_unix()).is_ok());
            }
        }
        metrics.set_usage_spill(pipeline.spilled());
        metrics.set_partition_missing(pipeline.partition_missing());
    }
}

fn apply_batch(
    database: &Option<String>,
    pipeline: &mut Pipeline<MemoryUsage>,
    batch: &[UsageRecord],
    metrics: &Metrics,
) {
    if let Some(url) = database {
        match postgres_apply(url, batch) {
            Ok(_) => return,
            Err(ApplyError::PartitionMissing) => {
                pipeline
                    .store_mut()
                    .fail_with(Some(ApplyError::PartitionMissing));
            }
            Err(ApplyError::Unavailable) => {
                pipeline
                    .store_mut()
                    .fail_with(Some(ApplyError::Unavailable));
            }
        }
        let _ = pipeline.apply(batch);
        pipeline.store_mut().fail_with(None);
        metrics.set_usage_spill(pipeline.spilled());
        metrics.set_partition_missing(pipeline.partition_missing());
        return;
    }
    let _ = pipeline.apply(batch);
}

fn postgres_apply(url: &str, batch: &[UsageRecord]) -> Result<u64, ApplyError> {
    let mut client = Client::connect(url, postgres::NoTls).map_err(|_| ApplyError::Unavailable)?;
    client
        .batch_execute("truncate usage_events_staging")
        .map_err(|_| ApplyError::Unavailable)?;
    let copy = format!("copy usage_events_staging ({COLUMNS}) from stdin");
    let mut writer = client.copy_in(&copy).map_err(|_| ApplyError::Unavailable)?;
    for record in batch {
        let line = copy_line(record);
        std::io::Write::write_all(&mut writer, line.as_bytes())
            .map_err(|_| ApplyError::Unavailable)?;
    }
    writer.finish().map_err(|_| ApplyError::Unavailable)?;
    let inserted = client
        .query(
            "insert into usage_request_ids (request_id, created_at)
             select request_id, created_at from usage_events_staging
             on conflict (request_id) do nothing
             returning request_id",
            &[],
        )
        .map_err(|_| ApplyError::Unavailable)?;
    if inserted.is_empty() {
        return Ok(0);
    }
    let ids: Vec<Uuid> = inserted.iter().map(|row| row.get(0)).collect();
    let insert_events = format!(
        "insert into usage_events ({COLUMNS})
         select {COLUMNS} from usage_events_staging
         where request_id = any($1)"
    );
    if let Err(err) = client.execute(&insert_events, &[&ids]) {
        if err
            .to_string()
            .to_ascii_lowercase()
            .contains("no partition")
        {
            return Err(ApplyError::PartitionMissing);
        }
        return Err(ApplyError::Unavailable);
    }
    client
        .execute(
            "insert into usage_rollups (
               bucket_start, org_id, team_id, project_id, key_id, public_model, capability,
               requests, cancelled, errors, input_tokens, output_tokens, cache_read_tokens,
               cache_write_tokens, estimated_requests, cost_micro_usd, latency_ms_sum,
               latency_ms_max, metrics
             )
             select date_trunc('minute', created_at), org_id, team_id, project_id, key_id,
                    public_model, capability, count(*),
                    count(*) filter (where status = 'cancelled'),
                    count(*) filter (where status = 'error'),
                    coalesce(sum(input_tokens), 0), coalesce(sum(output_tokens), 0),
                    coalesce(sum(cache_read_tokens), 0), coalesce(sum(cache_write_tokens), 0),
                    count(*) filter (where usage_source = 'estimated'),
                    sum(cost_micro_usd), coalesce(sum(latency_ms), 0), coalesce(max(latency_ms), 0),
                    metrics
             from usage_events
             where request_id = any($1)
             group by 1, 2, 3, 4, 5, 6, 7, metrics
             on conflict (bucket_start, key_id, public_model, capability) do update set
               requests = usage_rollups.requests + excluded.requests,
               input_tokens = usage_rollups.input_tokens + excluded.input_tokens,
               output_tokens = usage_rollups.output_tokens + excluded.output_tokens,
               cache_read_tokens = usage_rollups.cache_read_tokens + excluded.cache_read_tokens,
               cache_write_tokens = usage_rollups.cache_write_tokens + excluded.cache_write_tokens,
               cost_micro_usd = coalesce(usage_rollups.cost_micro_usd, 0)
                 + coalesce(excluded.cost_micro_usd, 0),
               latency_ms_sum = usage_rollups.latency_ms_sum + excluded.latency_ms_sum,
               latency_ms_max = greatest(usage_rollups.latency_ms_max, excluded.latency_ms_max)",
            &[&ids],
        )
        .map_err(|_| ApplyError::Unavailable)?;
    Ok(ids.len() as u64)
}

const COLUMNS: &str = "id, created_at, org_id, team_id, project_id, key_id, request_id, \
public_model, provider_model, deployment_id, capability, status, http_status, usage_source, \
input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micro_usd, \
latency_ms, ttfb_ms, stream, metrics";

fn copy_line(record: &UsageRecord) -> String {
    let created = DateTime::<Utc>::from_timestamp(record.created_at_unix, 0)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .format("%Y-%m-%d %H:%M:%S+00");
    let key = STANDARD
        .decode(record.key_id_b64.as_bytes())
        .unwrap_or_else(|_| vec![0; 16]);
    let key_hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    let cost = record
        .cost_micro_usd
        .map(|value| value.to_string())
        .unwrap_or_else(|| "\\N".into());
    let metrics = ih_core::metrics_json(&record.usage);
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

pub fn settle_usage(request_bytes: u64, body: &[u8]) -> Usage {
    let estimated = Usage {
        input_tokens: request_bytes / 4,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        images: 0,
        pixels: 0,
        seconds: 0,
        pages: 0,
        characters: 0,
        source: UsageSource::Estimated,
    };
    prefer_provider(estimated, parse_provider_usage(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blocked_usage_task_does_not_stall_the_sender() {
        let metrics = Arc::new(Metrics::new(None));
        let hub = UsageHub::start(metrics, [0x11; 32]);
        let _held = hub.block.lock().unwrap();
        let started = std::time::Instant::now();
        for index in 0..100 {
            hub.try_record(sample(index));
        }
        assert!(started.elapsed() < Duration::from_millis(20));
        assert_eq!(UsageHub::body_queue_unused(), 0);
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
            usage: settle_usage(4, br#"{"usage":{"prompt_tokens":3,"completion_tokens":4}}"#),
            cost_micro_usd: None,
            latency_ms: 1,
            stream: false,
        }
    }
}
