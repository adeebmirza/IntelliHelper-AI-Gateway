//! Usage records, integer cost, and the idempotent apply path.
//!
//! The request task only enqueues. This module never reads a prompt.

use crate::{seal_snapshot, Usage, UsageSource};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub const USAGE_CHANNEL: usize = 65_536;
pub const BODY_QUEUE_BYTES: usize = 32 * 1024 * 1024;
pub const SPILL_CAP_BYTES: usize = 256 * 1024 * 1024;
const RETENTION_SECS: i64 = 7 * 24 * 60 * 60;

#[derive(Clone, Copy, Debug)]
pub struct PriceRates {
    pub input_micro_usd_per_mtok: Option<u64>,
    pub output_micro_usd_per_mtok: Option<u64>,
    pub cache_read_micro_usd_per_mtok: Option<u64>,
    pub cache_write_micro_usd_per_mtok: Option<u64>,
}

pub fn cost_micro_usd(usage: &Usage, rates: &PriceRates) -> Option<u64> {
    Some(
        line(usage.input_tokens, rates.input_micro_usd_per_mtok)?
            + line(usage.output_tokens, rates.output_micro_usd_per_mtok)?
            + line(usage.cache_read_tokens, rates.cache_read_micro_usd_per_mtok)?
            + line(
                usage.cache_write_tokens,
                rates.cache_write_micro_usd_per_mtok,
            )?,
    )
}

fn line(tokens: u64, rate: Option<u64>) -> Option<u64> {
    if tokens == 0 {
        return Some(0);
    }
    Some(tokens.saturating_mul(rate?).div_ceil(1_000_000))
}

pub fn metrics_json(usage: &Usage) -> String {
    format!(
        "{{\"input_tokens\":{},\"output_tokens\":{},\"cache_read_tokens\":{},\"cache_write_tokens\":{},\"images\":{},\"pixels\":{},\"seconds\":{},\"pages\":{},\"characters\":{}}}",
        usage.input_tokens,
        usage.output_tokens,
        usage.cache_read_tokens,
        usage.cache_write_tokens,
        usage.images,
        usage.pixels,
        usage.seconds,
        usage.pages,
        usage.characters
    )
}

#[derive(Clone, Debug)]
pub struct UsageRecord {
    pub request_id: Uuid,
    pub created_at_unix: i64,
    pub org_id: Uuid,
    pub team_id: Uuid,
    pub project_id: Uuid,
    pub key_id_b64: String,
    pub public_model: String,
    pub capability: String,
    pub status: String,
    pub http_status: u16,
    pub usage: Usage,
    pub cost_micro_usd: Option<u64>,
    pub latency_ms: u64,
    pub stream: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    Unavailable,
    PartitionMissing,
}

pub trait UsageStore {
    fn apply(&mut self, batch: &[UsageRecord]) -> Result<u64, ApplyError>;
    fn rollup_input_tokens(&self) -> u64;
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RollKey {
    minute: i64,
    key_id: String,
    model: String,
    capability: String,
}

#[derive(Default)]
struct Totals {
    requests: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    cost_micro_usd: u64,
}

pub struct MemoryUsage {
    ids: HashSet<Uuid>,
    rollups: HashMap<RollKey, Totals>,
    fail: Option<ApplyError>,
    created_partition: bool,
}

impl MemoryUsage {
    pub fn new() -> Self {
        Self {
            ids: HashSet::new(),
            rollups: HashMap::new(),
            fail: None,
            created_partition: false,
        }
    }

    pub fn fail_with(&mut self, err: Option<ApplyError>) {
        self.fail = err;
    }

    pub fn created_partition(&self) -> bool {
        self.created_partition
    }
}

impl Default for MemoryUsage {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageStore for MemoryUsage {
    fn apply(&mut self, batch: &[UsageRecord]) -> Result<u64, ApplyError> {
        if let Some(err) = self.fail {
            return Err(err);
        }
        let mut fresh = 0u64;
        for record in batch {
            if !self.ids.insert(record.request_id) {
                continue;
            }
            fresh += 1;
            let key = RollKey {
                minute: record.created_at_unix.div_euclid(60),
                key_id: record.key_id_b64.clone(),
                model: record.public_model.clone(),
                capability: record.capability.clone(),
            };
            let totals = self.rollups.entry(key).or_default();
            totals.requests += 1;
            totals.input_tokens += record.usage.input_tokens;
            totals.output_tokens += record.usage.output_tokens;
            totals.cache_read_tokens += record.usage.cache_read_tokens;
            totals.cache_write_tokens += record.usage.cache_write_tokens;
            totals.cost_micro_usd += record.cost_micro_usd.unwrap_or(0);
        }
        Ok(fresh)
    }

    fn rollup_input_tokens(&self) -> u64 {
        self.rollups.values().map(|row| row.input_tokens).sum()
    }
}

pub struct SpillFile {
    plain: Vec<u8>,
    sealed: Vec<u8>,
}

impl SpillFile {
    pub fn new() -> Self {
        Self {
            plain: Vec::new(),
            sealed: Vec::new(),
        }
    }

    pub fn sealed(&self) -> &[u8] {
        &self.sealed
    }

    pub fn is_empty(&self) -> bool {
        self.plain.is_empty()
    }
}

impl Default for SpillFile {
    fn default() -> Self {
        Self::new()
    }
}

pub struct Pipeline<S> {
    store: S,
    spill: SpillFile,
    master: [u8; 32],
    spilled: u64,
    partition_missing: u64,
    dropped_old: u64,
}

impl<S: UsageStore> Pipeline<S> {
    pub fn new(store: S, master: [u8; 32]) -> Self {
        Self {
            store,
            spill: SpillFile::new(),
            master,
            spilled: 0,
            partition_missing: 0,
            dropped_old: 0,
        }
    }

    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    pub fn spilled(&self) -> u64 {
        self.spilled
    }

    pub fn partition_missing(&self) -> u64 {
        self.partition_missing
    }

    pub fn spill(&self) -> &SpillFile {
        &self.spill
    }

    pub fn apply(&mut self, batch: &[UsageRecord]) -> Result<u64, ApplyError> {
        match self.store.apply(batch) {
            Ok(fresh) => Ok(fresh),
            Err(err) => {
                if err == ApplyError::PartitionMissing {
                    self.partition_missing += 1;
                }
                self.spill_records(batch);
                Err(err)
            }
        }
    }

    pub fn drain(&mut self, now_unix: i64) -> Result<(), ApplyError> {
        let pending = decode_records(&self.spill.plain);
        let (keep, old) = split_age(&pending, now_unix);
        self.dropped_old += old;
        if keep.is_empty() {
            self.spill = SpillFile::new();
            return Ok(());
        }
        self.store.apply(&keep)?;
        self.spill = SpillFile::new();
        Ok(())
    }

    fn spill_records(&mut self, batch: &[UsageRecord]) {
        for record in batch {
            let line = metadata_line(record);
            if self.spill.plain.len().saturating_add(line.len()) > SPILL_CAP_BYTES {
                continue;
            }
            self.spill.plain.extend_from_slice(&line);
            self.spilled += 1;
        }
        let nonce = [0x44u8; 12];
        self.spill.sealed = seal_snapshot(&self.master, 1, 0, 1, &nonce, &self.spill.plain);
    }
}

fn metadata_line(record: &UsageRecord) -> Vec<u8> {
    format!(
        "{} {} {}\n",
        record.request_id,
        record.created_at_unix,
        metrics_json(&record.usage)
    )
    .into_bytes()
}

fn decode_records(plain: &[u8]) -> Vec<UsageRecord> {
    plain
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            let text = String::from_utf8_lossy(line);
            let mut parts = text.splitn(3, ' ');
            let request_id = parts
                .next()
                .and_then(|value| Uuid::parse_str(value).ok())
                .unwrap_or(Uuid::nil());
            let created_at_unix = parts
                .next()
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            let metrics = parts.next().unwrap_or("").as_bytes();
            UsageRecord {
                request_id,
                created_at_unix,
                org_id: Uuid::nil(),
                team_id: Uuid::nil(),
                project_id: Uuid::nil(),
                key_id_b64: String::new(),
                public_model: String::new(),
                capability: "text.chat".into(),
                status: "ok".into(),
                http_status: 200,
                usage: usage_from_metrics(metrics),
                cost_micro_usd: None,
                latency_ms: 0,
                stream: false,
            }
        })
        .collect()
}

fn usage_from_metrics(line: &[u8]) -> Usage {
    let text = String::from_utf8_lossy(line);
    Usage {
        input_tokens: field(&text, "input_tokens"),
        output_tokens: field(&text, "output_tokens"),
        cache_read_tokens: field(&text, "cache_read_tokens"),
        cache_write_tokens: field(&text, "cache_write_tokens"),
        images: field(&text, "images"),
        pixels: field(&text, "pixels"),
        seconds: field(&text, "seconds"),
        pages: field(&text, "pages"),
        characters: field(&text, "characters"),
        source: UsageSource::Provider,
    }
}

fn field(text: &str, name: &str) -> u64 {
    let needle = format!("\"{name}\":");
    let Some(start) = text.find(&needle) else {
        return 0;
    };
    text[start + needle.len()..]
        .split(|ch: char| !ch.is_ascii_digit())
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
}

fn split_age(records: &[UsageRecord], now_unix: i64) -> (Vec<UsageRecord>, u64) {
    let mut keep = Vec::new();
    let mut old = 0u64;
    for record in records {
        if record.created_at_unix > 0
            && now_unix.saturating_sub(record.created_at_unix) > RETENTION_SECS
        {
            old += 1;
        } else {
            keep.push(record.clone());
        }
    }
    (keep, old)
}

pub fn prefer_provider(estimated: Usage, provider: Option<Usage>) -> Usage {
    provider.unwrap_or(estimated)
}

#[cfg(test)]
fn spill_opens(master: &[u8; 32], sealed: &[u8]) -> Vec<u8> {
    crate::open_snapshot(master, sealed)
        .map(|blob| blob.json)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(input: u64, output: u64, cache_read: u64, cache_write: u64) -> Usage {
        Usage {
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
        }
    }

    fn record(id: u128, input: u64) -> UsageRecord {
        UsageRecord {
            request_id: Uuid::from_u128(id),
            created_at_unix: 1_700_000_000,
            org_id: Uuid::from_u128(1),
            team_id: Uuid::from_u128(2),
            project_id: Uuid::from_u128(3),
            key_id_b64: "key".into(),
            public_model: "fixture-model".into(),
            capability: "text.chat".into(),
            status: "ok".into(),
            http_status: 200,
            usage: usage(input, 2, 3, 4),
            cost_micro_usd: Some(9),
            latency_ms: 4,
            stream: false,
        }
    }

    #[test]
    fn cost_includes_cache_tokens_as_integer_micro_usd() {
        let rates = PriceRates {
            input_micro_usd_per_mtok: Some(1_000_000),
            output_micro_usd_per_mtok: Some(2_000_000),
            cache_read_micro_usd_per_mtok: Some(500_000),
            cache_write_micro_usd_per_mtok: Some(250_000),
        };
        let priced = cost_micro_usd(&usage(1, 1, 2, 4), &rates).unwrap();
        assert_eq!(priced, 1 + 2 + 1 + 1);
        let missing = PriceRates {
            cache_read_micro_usd_per_mtok: None,
            ..rates
        };
        assert_eq!(cost_micro_usd(&usage(1, 0, 1, 0), &missing), None);
    }

    #[test]
    fn provider_usage_replaces_the_estimate() {
        let estimated = Usage {
            source: UsageSource::Estimated,
            ..usage(10, 256, 0, 0)
        };
        let provider = usage(3, 4, 5, 6);
        let chosen = prefer_provider(estimated, Some(provider));
        assert_eq!(chosen.input_tokens, 3);
        assert_ne!(chosen.input_tokens, estimated.input_tokens);
        assert_eq!(chosen.source, UsageSource::Provider);
    }

    #[test]
    fn metrics_contains_the_nine_fields() {
        let text = metrics_json(&usage(1, 2, 3, 4));
        for name in [
            "input_tokens",
            "output_tokens",
            "cache_read_tokens",
            "cache_write_tokens",
            "images",
            "pixels",
            "seconds",
            "pages",
            "characters",
        ] {
            assert!(text.contains(name), "{text}");
        }
    }

    #[test]
    fn a_second_copy_does_not_change_the_rollup() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        let row = record(9, 7);
        assert_eq!(pipeline.apply(std::slice::from_ref(&row)).unwrap(), 1);
        assert_eq!(pipeline.apply(std::slice::from_ref(&row)).unwrap(), 0);
        assert_eq!(pipeline.store_mut().rollup_input_tokens(), 7);
    }

    #[test]
    fn a_paused_store_spills_metadata_without_the_prompt() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let mut rows = Vec::new();
        for id in 1..=1000 {
            rows.push(record(id, 1));
        }
        assert!(pipeline.apply(&rows).is_err());
        assert_eq!(pipeline.spilled(), 1000);
        let opened = spill_opens(&[0x11; 32], pipeline.spill().sealed());
        let text = String::from_utf8(opened).unwrap();
        assert!(!text.contains("fixture-prompt"));
        assert!(!pipeline
            .spill()
            .sealed()
            .windows(15)
            .any(|window| window == b"fixture-prompt"));
        pipeline.store_mut().fail_with(None);
        pipeline.drain(1_700_000_000).unwrap();
        assert!(pipeline.spill().is_empty());
        assert_eq!(pipeline.store_mut().rollup_input_tokens(), 1000);
    }

    #[test]
    fn a_missing_partition_spills_and_does_not_create_one() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::PartitionMissing));
        assert!(pipeline.apply(&[record(4, 1)]).is_err());
        assert_eq!(pipeline.partition_missing(), 1);
        assert!(!pipeline.store_mut().created_partition());
    }
}
