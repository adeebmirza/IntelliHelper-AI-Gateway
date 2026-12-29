//! Prometheus text on the admin port. Labels never carry a URL.

use ih_modalities_reserved as reserved;
use ih_providers_anthropic::{COUNT_TOKENS_PATH, MESSAGES};
use ih_providers_openai::{CHAT, EMBEDDINGS};
use ih_providers_search::SEARCH;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const BUCKETS: [f64; 12] = [
    0.0005, 0.001, 0.002, 0.005, 0.01, 0.014, 0.05, 0.1, 0.25, 0.5, 1.0, 5.0,
];

/// Every label a route crate can produce. The slot index is the position here.
const ROUTES: &[&str] = &[
    CHAT,
    EMBEDDINGS,
    MESSAGES,
    COUNT_TOKENS_PATH,
    reserved::OCR,
    reserved::BATCHES,
    reserved::VIDEOS,
    reserved::VIDEO_JOB,
    reserved::IMAGES_GENERATIONS,
    reserved::IMAGES_EDITS,
    reserved::IMAGES_VARIATIONS,
    reserved::AUDIO_TRANSCRIPTIONS,
    reserved::AUDIO_SPEECH,
    SEARCH,
];

struct Hist {
    buckets: [AtomicU64; 12],
    inf: AtomicU64,
    sum_ns: AtomicU64,
    count: AtomicU64,
}

impl Hist {
    fn new() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            inf: AtomicU64::new(0),
            sum_ns: AtomicU64::new(0),
            count: AtomicU64::new(0),
        }
    }

    fn observe(&self, duration: Duration) {
        let seconds = duration.as_secs_f64();
        self.count.fetch_add(1, Ordering::Relaxed);
        self.sum_ns
            .fetch_add((seconds * 1_000_000_000.0) as u64, Ordering::Relaxed);
        for (index, edge) in BUCKETS.iter().enumerate() {
            if seconds <= *edge {
                self.buckets[index].fetch_add(1, Ordering::Relaxed);
                return;
            }
        }
        self.inf.fetch_add(1, Ordering::Relaxed);
    }

    fn samples(&self) -> u64 {
        self.count.load(Ordering::Relaxed)
    }

    fn render(&self, name: &str, labels: &str, out: &mut String) {
        let mut cumulative = 0u64;
        for (index, edge) in BUCKETS.iter().enumerate() {
            cumulative += self.buckets[index].load(Ordering::Relaxed);
            out.push_str(&format!(
                "{name}_bucket{{{labels},le=\"{edge}\"}} {cumulative}\n"
            ));
        }
        cumulative += self.inf.load(Ordering::Relaxed);
        out.push_str(&format!(
            "{name}_bucket{{{labels},le=\"+Inf\"}} {cumulative}\n"
        ));
        let sum = self.sum_ns.load(Ordering::Relaxed) as f64 / 1_000_000_000.0;
        let count = self.count.load(Ordering::Relaxed);
        out.push_str(&format!("{name}_sum{{{labels}}} {sum:.9}\n"));
        out.push_str(&format!("{name}_count{{{labels}}} {count}\n"));
    }
}

struct RouteHist {
    slots: Vec<Hist>,
}

impl RouteHist {
    fn new() -> Self {
        Self {
            slots: (0..=ROUTES.len()).map(|_| Hist::new()).collect(),
        }
    }

    fn slot(&self, route: &str) -> &Hist {
        let index = ROUTES
            .iter()
            .position(|item| *item == route)
            .unwrap_or(ROUTES.len());
        &self.slots[index]
    }

    fn observe(&self, route: &str, duration: Duration) {
        self.slot(route).observe(duration);
    }
}

pub struct Metrics {
    overhead: RouteHist,
    ttfb: RouteHist,
    duration: Mutex<HashMap<(&'static str, u16), Hist>>,
    inflight: AtomicUsize,
    pool_idle: AtomicUsize,
    deployment_id: Mutex<Option<String>>,
    circuit_open: Mutex<Vec<(String, u64)>>,
    circuit_forced: AtomicU64,
    snapshot_revision: AtomicU64,
    snapshot_age_ms: AtomicU64,
    snapshot_rejected: AtomicU64,
    lease_degraded: AtomicU64,
    lease_dropped: AtomicU64,
    rate_limited: AtomicU64,
    usage_dropped: AtomicU64,
    usage_estimated: AtomicU64,
    usage_spill: AtomicU64,
    metadata_spill: AtomicU64,
    partition_missing: AtomicU64,
    metadata_dropped: AtomicU64,
    body_dropped: AtomicU64,
}

impl Metrics {
    pub fn new(deployment_id: Option<String>) -> Self {
        Self {
            overhead: RouteHist::new(),
            ttfb: RouteHist::new(),
            duration: Mutex::new(HashMap::new()),
            inflight: AtomicUsize::new(0),
            pool_idle: AtomicUsize::new(0),
            deployment_id: Mutex::new(deployment_id),
            circuit_open: Mutex::new(Vec::new()),
            circuit_forced: AtomicU64::new(0),
            snapshot_revision: AtomicU64::new(0),
            snapshot_age_ms: AtomicU64::new(0),
            snapshot_rejected: AtomicU64::new(0),
            lease_degraded: AtomicU64::new(0),
            lease_dropped: AtomicU64::new(0),
            rate_limited: AtomicU64::new(0),
            usage_dropped: AtomicU64::new(0),
            usage_estimated: AtomicU64::new(0),
            usage_spill: AtomicU64::new(0),
            metadata_spill: AtomicU64::new(0),
            partition_missing: AtomicU64::new(0),
            metadata_dropped: AtomicU64::new(0),
            body_dropped: AtomicU64::new(0),
        }
    }

    pub fn snapshot_rejected(&self) -> u64 {
        self.snapshot_rejected.load(Ordering::Relaxed)
    }

    pub fn add_snapshot_rejected(&self) {
        self.snapshot_rejected.fetch_add(1, Ordering::Relaxed);
    }

    pub fn set_lease_degraded(&self, degraded: bool) {
        self.lease_degraded
            .store(u64::from(degraded), Ordering::Relaxed);
    }

    pub fn add_rate_limited(&self) {
        self.rate_limited.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_usage_dropped(&self) {
        self.usage_dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_usage_estimated(&self) {
        self.usage_estimated.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_metadata_dropped(&self) {
        self.metadata_dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_body_dropped(&self) {
        self.body_dropped.fetch_add(1, Ordering::Relaxed);
    }

    pub fn set_usage_spill(&self, value: u64) {
        self.usage_spill.store(value, Ordering::Relaxed);
    }

    pub fn set_metadata_spill(&self, value: u64) {
        self.metadata_spill.store(value, Ordering::Relaxed);
    }

    pub fn set_partition_missing(&self, value: u64) {
        self.partition_missing.store(value, Ordering::Relaxed);
    }

    pub fn set_lease_dropped(&self, value: u64) {
        self.lease_dropped.store(value, Ordering::Relaxed);
    }

    pub fn set_deployment(&self, deployment_id: Option<String>) {
        *self
            .deployment_id
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = deployment_id;
    }

    pub fn add_circuit_forced(&self) {
        self.circuit_forced.fetch_add(1, Ordering::Relaxed);
    }

    pub fn set_circuit_open(&self, rows: Vec<(String, u64)>) {
        *self
            .circuit_open
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = rows;
    }

    pub fn observe_overhead(&self, route: &str, duration: Duration) {
        self.overhead.observe(route, duration);
    }

    pub fn observe_ttfb(&self, route: &str, duration: Duration) {
        self.ttfb.observe(route, duration);
    }

    pub fn observe_duration(&self, route: &'static str, status: u16, duration: Duration) {
        let mut rows = self.duration.lock().unwrap_or_else(|err| err.into_inner());
        rows.entry((route, status))
            .or_insert_with(Hist::new)
            .observe(duration);
    }

    pub fn set_inflight(&self, value: usize) {
        self.inflight.store(value, Ordering::Relaxed);
    }

    pub fn set_pool_idle(&self, value: usize) {
        self.pool_idle.store(value, Ordering::Relaxed);
    }

    pub fn set_snapshot(&self, revision: u64, age: Duration) {
        self.snapshot_revision.store(revision, Ordering::Relaxed);
        self.snapshot_age_ms
            .store(age.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        render_routes(
            &mut out,
            "ih_overhead_header_to_upstream_seconds",
            &self.overhead,
            |route| format!("route=\"{route}\""),
        );
        let deployment = self
            .deployment_id
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let upstream = deployment.as_deref().unwrap_or("none");
        render_routes(&mut out, "ih_ttfb_seconds", &self.ttfb, |route| {
            format!("route=\"{route}\",upstream=\"{upstream}\"")
        });
        drop(deployment);
        let rows = self.duration.lock().unwrap_or_else(|err| err.into_inner());
        if !rows.is_empty() {
            out.push_str("# TYPE ih_request_duration_seconds histogram\n");
        }
        for ((route, status), hist) in rows.iter() {
            hist.render(
                "ih_request_duration_seconds",
                &format!("route=\"{route}\",status=\"{status}\""),
                &mut out,
            );
        }
        drop(rows);
        out.push_str("# TYPE ih_inflight_requests gauge\n");
        out.push_str(&format!(
            "ih_inflight_requests {}\n",
            self.inflight.load(Ordering::Relaxed)
        ));
        let idle_id = self
            .deployment_id
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone();
        if let Some(id) = idle_id {
            out.push_str("# TYPE ih_upstream_pool_idle gauge\n");
            out.push_str(&format!(
                "ih_upstream_pool_idle{{deployment_id=\"{id}\"}} {}\n",
                self.pool_idle.load(Ordering::Relaxed)
            ));
        }
        out.push_str("# TYPE ih_snapshot_revision gauge\n");
        out.push_str(&format!(
            "ih_snapshot_revision {}\n",
            self.snapshot_revision.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_snapshot_age_seconds gauge\n");
        let age = self.snapshot_age_ms.load(Ordering::Relaxed) as f64 / 1000.0;
        out.push_str(&format!("ih_snapshot_age_seconds {age:.3}\n"));
        out.push_str("# TYPE ih_circuit_open gauge\n");
        let open = self
            .circuit_open
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        for (id, value) in open.iter() {
            out.push_str(&format!(
                "ih_circuit_open{{deployment_id=\"{id}\"}} {value}\n"
            ));
        }
        drop(open);
        out.push_str("# TYPE ih_snapshot_rejected_total counter\n");
        out.push_str(&format!(
            "ih_snapshot_rejected_total {}\n",
            self.snapshot_rejected.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_lease_degraded gauge\n");
        out.push_str(&format!(
            "ih_lease_degraded {}\n",
            self.lease_degraded.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_lease_reconcile_dropped_total counter\n");
        out.push_str(&format!(
            "ih_lease_reconcile_dropped_total {}\n",
            self.lease_dropped.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_rate_limit_denied_total counter\n");
        out.push_str(&format!(
            "ih_rate_limit_denied_total {}\n",
            self.rate_limited.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_usage_dropped_total counter\n");
        out.push_str(&format!(
            "ih_usage_dropped_total {}\n",
            self.usage_dropped.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_usage_estimated_total counter\n");
        out.push_str(&format!(
            "ih_usage_estimated_total {}\n",
            self.usage_estimated.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_request_metadata_dropped_total counter\n");
        out.push_str(&format!(
            "ih_request_metadata_dropped_total {}\n",
            self.metadata_dropped.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_body_dropped_total counter\n");
        out.push_str(&format!(
            "ih_body_dropped_total {}\n",
            self.body_dropped.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_usage_spill_total counter\n");
        out.push_str(&format!(
            "ih_usage_spill_total {}\n",
            self.usage_spill.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_request_metadata_spill_total counter\n");
        out.push_str(&format!(
            "ih_request_metadata_spill_total {}\n",
            self.metadata_spill.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_partition_missing gauge\n");
        out.push_str(&format!(
            "ih_partition_missing {}\n",
            self.partition_missing.load(Ordering::Relaxed)
        ));
        out.push_str("# TYPE ih_circuit_forced_total counter\n");
        out.push_str(&format!(
            "ih_circuit_forced_total {}\n",
            self.circuit_forced.load(Ordering::Relaxed)
        ));
        out
    }
}

fn render_routes(out: &mut String, name: &str, hist: &RouteHist, labels: impl Fn(&str) -> String) {
    let mut typed = false;
    let mut paint = |label: &str, slot: &Hist| {
        if slot.samples() == 0 {
            return;
        }
        if !typed {
            out.push_str(&format!("# TYPE {name} histogram\n"));
            typed = true;
        }
        slot.render(name, &labels(label), out);
    };
    for (route, slot) in ROUTES.iter().zip(hist.slots.iter()) {
        paint(route, slot);
    }
    if let Some(slot) = hist.slots.get(ROUTES.len()) {
        paint("other", slot);
    }
}

/// Smallest histogram `le` that covers at least 99% of samples.
/// `None` when there are no samples. `+Inf` is `f64::INFINITY`.
pub fn p99_upper_bound(rendered: &str, metric: &str) -> Option<f64> {
    let mut count = 0u64;
    let mut buckets = Vec::new();
    for line in rendered.lines() {
        if let Some(rest) = line.strip_prefix(&format!("{metric}_count{{")) {
            count = rest
                .split_whitespace()
                .nth(1)
                .unwrap_or("0")
                .parse()
                .unwrap_or(0);
        } else if line.starts_with(&format!("{metric}_bucket{{")) {
            let le = line
                .split("le=\"")
                .nth(1)
                .and_then(|text| text.split('"').next())
                .unwrap_or("");
            let value = if le == "+Inf" {
                f64::INFINITY
            } else {
                le.parse().unwrap_or(f64::INFINITY)
            };
            let cumulative = line
                .split_whitespace()
                .next_back()
                .unwrap_or("0")
                .parse()
                .unwrap_or(0);
            buckets.push((value, cumulative));
        }
    }
    if count == 0 {
        return None;
    }
    let need = ((count as f64) * 0.99).ceil() as u64;
    buckets
        .into_iter()
        .find(|(_, cumulative)| *cumulative >= need)
        .map(|(le, _)| le)
}
