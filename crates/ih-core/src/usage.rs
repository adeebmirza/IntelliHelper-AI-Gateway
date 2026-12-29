//! Usage records, integer cost, and the idempotent apply path.
//!
//! The request task only enqueues. This module never reads a prompt.

use crate::{open_snapshot, seal_snapshot, Usage, UsageSource};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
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

/// Price one request.
///
/// `cache_included_in_input` is the OpenAI shape: `prompt_tokens` already
/// contains `cached_tokens`, so those tokens are billed at the cache-read
/// rate instead of the input rate. Anthropic reports cache read and cache
/// write beside `input_tokens`, so pass `false` and each field is billed on
/// its own rate. A blank cache rate falls back to the input rate. An explicit
/// zero stays zero.
pub fn charge_micro_usd(
    usage: &Usage,
    rates: &PriceRates,
    cache_included_in_input: bool,
) -> Option<u64> {
    let cache_read = if cache_included_in_input {
        usage.cache_read_tokens.min(usage.input_tokens)
    } else {
        usage.cache_read_tokens
    };
    let input = if cache_included_in_input {
        usage.input_tokens.saturating_sub(cache_read)
    } else {
        usage.input_tokens
    };
    let cache_read_rate = rates
        .cache_read_micro_usd_per_mtok
        .or(rates.input_micro_usd_per_mtok);
    let cache_write_rate = rates
        .cache_write_micro_usd_per_mtok
        .or(rates.input_micro_usd_per_mtok);
    Some(
        line(input, rates.input_micro_usd_per_mtok)?
            + line(usage.output_tokens, rates.output_micro_usd_per_mtok)?
            + line(cache_read, cache_read_rate)?
            + line(usage.cache_write_tokens, cache_write_rate)?,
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

/// Event metrics, plus whether this provider counts cache tokens inside input.
pub fn event_metrics_json(usage: &Usage, cache_in_input: Option<bool>) -> String {
    let mut json = metrics_json(usage);
    let Some(included) = cache_in_input else {
        return json;
    };
    json.pop();
    json.push_str(if included {
        ",\"cache_in_input\":true}"
    } else {
        ",\"cache_in_input\":false}"
    });
    json
}

fn cache_in_input_flag(metrics: &str) -> Option<bool> {
    if metrics.contains("\"cache_in_input\":true") {
        Some(true)
    } else if metrics.contains("\"cache_in_input\":false") {
        Some(false)
    } else {
        None
    }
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
    /// `Some(true)` when the provider counts cache reads inside input tokens.
    pub cache_in_input: Option<bool>,
}

/// One `request_metadata` row. Metadata only: no prompt, no response body.
#[derive(Clone, Debug)]
pub struct RequestMeta {
    pub request_id: Uuid,
    pub created_at_unix: i64,
    pub org_id: Uuid,
    pub team_id: Uuid,
    pub project_id: Uuid,
    pub key_id_b64: String,
    pub protocol: String,
    pub route: String,
    pub public_model: Option<String>,
    pub status: String,
    pub http_status: Option<i32>,
    pub latency_ms: Option<i32>,
    pub ttfb_ms: Option<i32>,
    pub stream: bool,
    pub error_code: Option<String>,
    pub body_object_key: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyError {
    Unavailable,
    PartitionMissing,
}

pub trait UsageStore {
    fn apply(&mut self, batch: &[UsageRecord]) -> Result<u64, ApplyError>;
    fn apply_meta(&mut self, rows: &[RequestMeta]) -> Result<u64, ApplyError>;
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
    meta_ids: HashSet<Uuid>,
    rollups: HashMap<RollKey, Totals>,
    fail: Option<ApplyError>,
    created_partition: bool,
}

impl MemoryUsage {
    pub fn new() -> Self {
        Self {
            ids: HashSet::new(),
            meta_ids: HashSet::new(),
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

    pub fn meta_rows(&self) -> u64 {
        self.meta_ids.len() as u64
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

    fn apply_meta(&mut self, rows: &[RequestMeta]) -> Result<u64, ApplyError> {
        if let Some(err) = self.fail {
            return Err(err);
        }
        let mut fresh = 0u64;
        for row in rows {
            if self.meta_ids.insert(row.request_id) {
                fresh += 1;
            }
        }
        Ok(fresh)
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
    spill_path: Option<PathBuf>,
    master: [u8; 32],
    spilled: u64,
    spilled_meta: u64,
    partition_missing: u64,
    dropped_old: u64,
}

impl<S: UsageStore> Pipeline<S> {
    pub fn new(store: S, master: [u8; 32]) -> Self {
        Self {
            store,
            spill: SpillFile::new(),
            spill_path: None,
            master,
            spilled: 0,
            spilled_meta: 0,
            partition_missing: 0,
            dropped_old: 0,
        }
    }

    /// Load a sealed spill from `path` and write later seals back to it.
    pub fn remember_spill(&mut self, path: PathBuf) {
        if let Ok(bytes) = std::fs::read(&path) {
            if let Ok(opened) = open_snapshot(&self.master, &bytes) {
                self.spill.plain = opened.json;
                self.spill.sealed = bytes;
            }
        }
        self.spill_path = Some(path);
    }

    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    pub fn spilled(&self) -> u64 {
        self.spilled
    }

    pub fn spilled_meta(&self) -> u64 {
        self.spilled_meta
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

    pub fn apply_meta(&mut self, rows: &[RequestMeta]) -> Result<u64, ApplyError> {
        match self.store.apply_meta(rows) {
            Ok(fresh) => Ok(fresh),
            Err(err) => {
                if err == ApplyError::PartitionMissing {
                    self.partition_missing += 1;
                }
                self.spill_meta(rows);
                Err(err)
            }
        }
    }

    pub fn drain(&mut self, now_unix: i64) -> Result<(), ApplyError> {
        let (usage, meta, expired) = self.peek_spill(now_unix);
        if !usage.is_empty() {
            self.store.apply(&usage)?;
        }
        if !meta.is_empty() {
            self.store.apply_meta(&meta)?;
        }
        self.discard_spill(expired);
        Ok(())
    }

    /// Rows still in the spill, minus ones older than the retention window.
    /// Does not delete the file. `expired` is how many rows were skipped.
    pub fn peek_spill(&self, now_unix: i64) -> (Vec<UsageRecord>, Vec<RequestMeta>, u64) {
        let rows = decode_rows(&self.spill.plain);
        let (keep, expired) = split_age(&rows, now_unix);
        let mut usage = Vec::new();
        let mut meta = Vec::new();
        for row in keep {
            match row {
                SpillRow::Usage(record) => usage.push(record),
                SpillRow::Meta(row) => meta.push(row),
            }
        }
        (usage, meta, expired)
    }

    /// Drop the in-memory spill and its file after those rows are durable.
    pub fn discard_spill(&mut self, expired: u64) {
        self.dropped_old += expired;
        self.spill = SpillFile::new();
        if let Some(path) = &self.spill_path {
            let _ = std::fs::remove_file(path);
        }
    }

    fn spill_records(&mut self, batch: &[UsageRecord]) {
        for record in batch {
            let line = usage_line(record);
            if self.spill.plain.len().saturating_add(line.len()) > SPILL_CAP_BYTES {
                continue;
            }
            self.spill.plain.extend_from_slice(&line);
            self.spilled += 1;
        }
        self.seal();
    }

    fn spill_meta(&mut self, rows: &[RequestMeta]) {
        for row in rows {
            let line = meta_line(row);
            if self.spill.plain.len().saturating_add(line.len()) > SPILL_CAP_BYTES {
                continue;
            }
            self.spill.plain.extend_from_slice(&line);
            self.spilled_meta += 1;
        }
        self.seal();
    }

    fn seal(&mut self) {
        let nonce = fresh_nonce();
        self.spill.sealed = seal_snapshot(&self.master, 1, 0, 1, &nonce, &self.spill.plain);
        if let Some(path) = &self.spill_path {
            let _ = write_sealed(path, &self.spill.sealed);
        }
    }
}

/// Eight random bytes identify this process. A counter fills the rest, so a
/// restart cannot repeat a nonce under the same master key.
fn fresh_nonce() -> [u8; 12] {
    static PREFIX: OnceLock<[u8; 8]> = OnceLock::new();
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let prefix = PREFIX.get_or_init(|| {
        let mut bytes = [0u8; 8];
        if getrandom::getrandom(&mut bytes).is_err() {
            let tick = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos() as u64)
                .unwrap_or(0);
            let mixed = tick
                ^ u64::from(std::process::id()).wrapping_shl(17)
                ^ (&bytes as *const u8 as u64);
            bytes = mixed.to_le_bytes();
        }
        bytes
    });
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut nonce = [0u8; 12];
    nonce[..8].copy_from_slice(prefix);
    nonce[8..].copy_from_slice(&(n as u32).to_le_bytes());
    nonce
}

fn write_sealed(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let mut tmp_name = path.as_os_str().to_owned();
    tmp_name.push(".tmp");
    let tmp = std::path::PathBuf::from(tmp_name);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    use std::io::Write;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)
}

/// One spill line. Metadata only in both kinds; a body never reaches this file.
#[derive(Clone)]
enum SpillRow {
    Usage(UsageRecord),
    Meta(RequestMeta),
}

fn usage_line(record: &UsageRecord) -> Vec<u8> {
    let cost = record
        .cost_micro_usd
        .map(|value| value.to_string())
        .unwrap_or_default();
    let source = match record.usage.source {
        UsageSource::Provider => "p",
        UsageSource::Estimated => "e",
    };
    let fields = [
        record.request_id.to_string(),
        record.created_at_unix.to_string(),
        record.org_id.to_string(),
        record.team_id.to_string(),
        record.project_id.to_string(),
        record.key_id_b64.clone(),
        record.public_model.clone(),
        record.capability.clone(),
        record.status.clone(),
        record.http_status.to_string(),
        cost,
        record.latency_ms.to_string(),
        if record.stream {
            "t".into()
        } else {
            "f".into()
        },
        event_metrics_json(&record.usage, record.cache_in_input),
        source.into(),
    ];
    let mut line = String::from("u");
    for field in fields {
        line.push('\t');
        line.push_str(&escape_field(&field));
    }
    line.push('\n');
    line.into_bytes()
}

fn meta_line(row: &RequestMeta) -> Vec<u8> {
    let optional = |value: &Option<String>| value.clone().unwrap_or_default();
    let number = |value: Option<i32>| value.map(|item| item.to_string()).unwrap_or_default();
    let fields = [
        row.request_id.to_string(),
        row.created_at_unix.to_string(),
        row.org_id.to_string(),
        row.team_id.to_string(),
        row.project_id.to_string(),
        row.key_id_b64.clone(),
        row.protocol.clone(),
        row.route.clone(),
        optional(&row.public_model),
        row.status.clone(),
        number(row.http_status),
        number(row.latency_ms),
        number(row.ttfb_ms),
        if row.stream { "t".into() } else { "f".into() },
        optional(&row.error_code),
        optional(&row.body_object_key),
    ];
    let mut line = String::from("m");
    for field in fields {
        line.push('\t');
        line.push_str(&escape_field(&field));
    }
    line.push('\n');
    line.into_bytes()
}

fn escape_field(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\t', "\\t")
        .replace('\n', "\\n")
}

fn unescape_field(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('t') => out.push('\t'),
            Some('n') => out.push('\n'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

fn decode_rows(plain: &[u8]) -> Vec<SpillRow> {
    plain
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            if line.first() == Some(&b'm') {
                SpillRow::Meta(decode_meta(line))
            } else {
                SpillRow::Usage(decode_usage(line))
            }
        })
        .collect()
}

fn decode_meta(line: &[u8]) -> RequestMeta {
    let text = String::from_utf8_lossy(line);
    let mut fields = text.split('\t');
    fields.next();
    let mut next = || fields.next().map(unescape_field).unwrap_or_default();
    let uuid = |value: String| Uuid::parse_str(&value).unwrap_or(Uuid::nil());
    let number = |value: String| value.parse::<i32>().ok();
    RequestMeta {
        request_id: uuid(next()),
        created_at_unix: next().parse().unwrap_or(0),
        org_id: uuid(next()),
        team_id: uuid(next()),
        project_id: uuid(next()),
        key_id_b64: next(),
        protocol: next(),
        route: next(),
        public_model: Some(next()).filter(|value| !value.is_empty()),
        status: next(),
        http_status: number(next()),
        latency_ms: number(next()),
        ttfb_ms: number(next()),
        stream: next() == "t",
        error_code: Some(next()).filter(|value| !value.is_empty()),
        body_object_key: Some(next()).filter(|value| !value.is_empty()),
    }
}

fn decode_usage(line: &[u8]) -> UsageRecord {
    if line.starts_with(b"u\t") {
        return decode_usage_fields(line);
    }
    let text = String::from_utf8_lossy(line);
    let body = text.strip_prefix("u ").unwrap_or(&text);
    let mut parts = body.splitn(3, ' ');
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
        cache_in_input: None,
    }
}

fn decode_usage_fields(line: &[u8]) -> UsageRecord {
    let text = String::from_utf8_lossy(line);
    let mut fields = text.split('\t');
    fields.next();
    let mut next = || fields.next().map(unescape_field).unwrap_or_default();
    let uuid = |value: String| Uuid::parse_str(&value).unwrap_or(Uuid::nil());
    let request_id = uuid(next());
    let created_at_unix = next().parse().unwrap_or(0);
    let org_id = uuid(next());
    let team_id = uuid(next());
    let project_id = uuid(next());
    let key_id_b64 = next();
    let public_model = next();
    let capability = {
        let value = next();
        if value.is_empty() {
            "text.chat".into()
        } else {
            value
        }
    };
    let status = {
        let value = next();
        if value.is_empty() {
            "ok".into()
        } else {
            value
        }
    };
    let http_status = next().parse().unwrap_or(200);
    let cost_micro_usd = next().parse().ok();
    let latency_ms = next().parse().unwrap_or(0);
    let stream = next() == "t";
    let metrics = next();
    let source = match next().as_str() {
        "e" => UsageSource::Estimated,
        _ => UsageSource::Provider,
    };
    let mut usage = usage_from_metrics(metrics.as_bytes());
    usage.source = source;
    let cache_in_input = cache_in_input_flag(&metrics);
    UsageRecord {
        request_id,
        created_at_unix,
        org_id,
        team_id,
        project_id,
        key_id_b64,
        public_model,
        capability,
        status,
        http_status,
        usage,
        cost_micro_usd,
        latency_ms,
        stream,
        cache_in_input,
    }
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

fn split_age(rows: &[SpillRow], now_unix: i64) -> (Vec<SpillRow>, u64) {
    let mut keep = Vec::new();
    let mut old = 0u64;
    for row in rows {
        let created_at_unix = match row {
            SpillRow::Usage(record) => record.created_at_unix,
            SpillRow::Meta(row) => row.created_at_unix,
        };
        if created_at_unix > 0 && now_unix.saturating_sub(created_at_unix) > RETENTION_SECS {
            old += 1;
        } else {
            keep.push(row.clone());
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
            cache_in_input: Some(true),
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
    fn openai_cached_prompt_tokens_are_not_billed_twice() {
        let rates = PriceRates {
            input_micro_usd_per_mtok: Some(1_000_000),
            output_micro_usd_per_mtok: Some(2_000_000),
            cache_read_micro_usd_per_mtok: Some(250_000),
            cache_write_micro_usd_per_mtok: Some(0),
        };
        // 11 prompt tokens include 4 cached. 7 fresh input + 4 cache read + 7 output.
        let priced = charge_micro_usd(&usage(11, 7, 4, 0), &rates, true).unwrap();
        assert_eq!(priced, 7 + 1 + 14);
    }

    #[test]
    fn anthropic_cache_read_and_write_are_billed_beside_input() {
        let rates = PriceRates {
            input_micro_usd_per_mtok: Some(3_000_000),
            output_micro_usd_per_mtok: Some(15_000_000),
            cache_read_micro_usd_per_mtok: Some(300_000),
            cache_write_micro_usd_per_mtok: Some(3_750_000),
        };
        // 100 fresh input, 2 output, 50 cache read, 10 cache write.
        let priced = charge_micro_usd(&usage(100, 2, 50, 10), &rates, false).unwrap();
        assert_eq!(priced, 300 + 30 + 15 + 38);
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

    #[test]
    fn request_metadata_spills_without_a_body_and_replays() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let row = meta(11);
        assert!(pipeline.apply_meta(std::slice::from_ref(&row)).is_err());
        assert_eq!(pipeline.spilled_meta(), 1);
        let opened = spill_opens(&[0x11; 32], pipeline.spill().sealed());
        let text = String::from_utf8(opened).unwrap();
        assert!(!text.contains("fixture-prompt"));
        assert!(text.contains("/v1/chat/completions"));
        pipeline.store_mut().fail_with(None);
        pipeline.drain(1_700_000_000).unwrap();
        assert!(pipeline.spill().is_empty());
        assert_eq!(pipeline.store_mut().meta_rows(), 1);
    }

    #[test]
    fn a_spilled_metadata_row_round_trips_awkward_fields() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let mut row = meta(12);
        row.public_model = Some("weird\tmodel\nname".into());
        row.error_code = Some("upstream\ttimeout".into());
        assert!(pipeline.apply_meta(std::slice::from_ref(&row)).is_err());
        let decoded = decode_rows(&pipeline.spill().plain);
        let SpillRow::Meta(back) = &decoded[0] else {
            panic!("expected a metadata row");
        };
        assert_eq!(back.request_id, row.request_id);
        assert_eq!(back.public_model.as_deref(), Some("weird\tmodel\nname"));
        assert_eq!(back.error_code.as_deref(), Some("upstream\ttimeout"));
        assert_eq!(back.body_object_key, None);
        assert!(!back.stream);
    }

    #[test]
    fn spilled_usage_keeps_billing_attribution_and_a_fresh_nonce() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let row = record(9, 7);
        assert!(pipeline.apply(std::slice::from_ref(&row)).is_err());
        let first = pipeline.spill().sealed().to_vec();
        assert!(pipeline.apply(&[record(10, 1)]).is_err());
        let second = pipeline.spill().sealed();
        assert_ne!(&first[16..28], &second[16..28]);
        let decoded = decode_rows(&pipeline.spill().plain);
        let SpillRow::Usage(back) = &decoded[0] else {
            panic!("expected a usage row");
        };
        assert_eq!(back.org_id, row.org_id);
        assert_eq!(back.team_id, row.team_id);
        assert_eq!(back.project_id, row.project_id);
        assert_eq!(back.key_id_b64, "key");
        assert_eq!(back.public_model, "fixture-model");
        assert_eq!(back.http_status, 200);
        assert_eq!(back.cost_micro_usd, Some(9));
        assert_ne!(back.org_id, Uuid::nil());
    }

    #[test]
    fn a_spill_older_than_the_window_is_discarded_rather_than_inserted() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let mut old = record(1, 5);
        old.created_at_unix = 1_700_000_000 - RETENTION_SECS - 1;
        let mut old_meta = meta(21);
        old_meta.created_at_unix = 1_700_000_000 - RETENTION_SECS - 1;
        assert!(pipeline
            .apply(&[old, record(2, 7)])
            .is_err_and(|err| err == ApplyError::Unavailable));
        assert!(pipeline
            .apply_meta(&[old_meta, meta(22)])
            .is_err_and(|err| err == ApplyError::Unavailable));
        assert_eq!(pipeline.spilled(), 2);
        assert_eq!(pipeline.spilled_meta(), 2);

        pipeline.store_mut().fail_with(None);
        pipeline.drain(1_700_000_000).unwrap();
        assert_eq!(pipeline.store_mut().rollup_input_tokens(), 7);
        assert_eq!(pipeline.store_mut().meta_rows(), 1);
        assert!(pipeline.spill().is_empty());
    }

    #[test]
    fn a_spill_at_the_edge_of_the_window_is_still_inserted() {
        let mut pipeline = Pipeline::new(MemoryUsage::new(), [0x11; 32]);
        pipeline
            .store_mut()
            .fail_with(Some(ApplyError::Unavailable));
        let mut edge = record(3, 5);
        edge.created_at_unix = 1_700_000_000 - RETENTION_SECS;
        assert!(pipeline.apply(&[edge]).is_err());
        pipeline.store_mut().fail_with(None);
        pipeline.drain(1_700_000_000).unwrap();
        assert_eq!(pipeline.store_mut().rollup_input_tokens(), 5);
    }

    fn meta(id: u128) -> RequestMeta {
        RequestMeta {
            request_id: Uuid::from_u128(id),
            created_at_unix: 1_700_000_000,
            org_id: Uuid::from_u128(1),
            team_id: Uuid::from_u128(2),
            project_id: Uuid::from_u128(3),
            key_id_b64: "a2V5".into(),
            protocol: "openai".into(),
            route: "/v1/chat/completions".into(),
            public_model: Some("fixture-model".into()),
            status: "ok".into(),
            http_status: Some(200),
            latency_ms: Some(4),
            ttfb_ms: Some(2),
            stream: false,
            error_code: None,
            body_object_key: None,
        }
    }
}
