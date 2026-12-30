//! Same-family route compile, target selection, and the process-local breaker.
//!
//! The gateway writes the status line only after an attempt is committed.
//! `start_another` is the decision that happens before that byte.

use crate::{Capability, CredentialProvider, DeploymentFamily, RouteStrategy, Snapshot};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::time::{Duration, Instant};
use uuid::Uuid;

/// Schema cap. A fifth attempt is not a configuration.
pub const MAX_ATTEMPTS: u8 = 3;

const OPEN_FOR: Duration = Duration::from_secs(30);
const WINDOW_SECS: u64 = 20;
const RATE_ATTEMPTS: u32 = 20;
const CONSECUTIVE_TRIP: u32 = 5;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompiledTarget {
    pub deployment_id: Uuid,
    pub position: u8,
    pub weight: u32,
}

#[derive(Clone, Debug)]
pub struct CompiledRoute {
    pub project_id: Uuid,
    pub public_model: String,
    pub capability: Capability,
    pub family: DeploymentFamily,
    pub strategy: RouteStrategy,
    pub max_attempts: u8,
    pub per_try: Duration,
    pub total: Duration,
    pub targets: Vec<CompiledTarget>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompileError {
    EmptyTargets,
    MaxAttempts,
    Position,
    Weight,
    MissingDeployment,
    MissingCredential,
    FamilyMismatch,
    MixedFamily,
    CapabilityMismatch,
    DuplicateRoute,
    DuplicateDeployment,
}

impl CompileError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EmptyTargets => "route has no targets",
            Self::MaxAttempts => "max_attempts must be from 1 to 3",
            Self::Position => "target position must be from 0 to 7",
            Self::Weight => "target weight must be from 0 to 1000",
            Self::MissingDeployment => "route target deployment is missing",
            Self::MissingCredential => "deployment credential is missing",
            Self::FamilyMismatch => "deployment family does not match the credential",
            Self::MixedFamily => "route targets must share one protocol family",
            Self::CapabilityMismatch => "route capability does not match the deployment",
            Self::DuplicateRoute => "duplicate route",
            Self::DuplicateDeployment => "duplicate deployment",
        }
    }
}

pub fn credential_family(provider: CredentialProvider) -> DeploymentFamily {
    match provider {
        CredentialProvider::Openai
        | CredentialProvider::OpenaiCompatible
        | CredentialProvider::GoogleAiStudio
        | CredentialProvider::VertexAi
        | CredentialProvider::Bedrock
        | CredentialProvider::BedrockMantle
        | CredentialProvider::Meta
        | CredentialProvider::Openrouter => DeploymentFamily::Openai,
        CredentialProvider::Anthropic | CredentialProvider::AnthropicCompatible => {
            DeploymentFamily::Anthropic
        }
        CredentialProvider::Search => DeploymentFamily::Search,
    }
}

pub fn compile_routes(snapshot: &Snapshot) -> Result<Vec<CompiledRoute>, CompileError> {
    let mut deployments = HashMap::new();
    for deployment in &snapshot.deployments {
        if deployments.insert(deployment.id, deployment).is_some() {
            return Err(CompileError::DuplicateDeployment);
        }
    }
    let mut credentials = HashMap::new();
    for credential in &snapshot.credentials {
        credentials.insert(credential.id, credential);
    }
    for deployment in &snapshot.deployments {
        let credential = credentials
            .get(&deployment.credential_id)
            .ok_or(CompileError::MissingCredential)?;
        if deployment.family != credential_family(credential.provider) {
            return Err(CompileError::FamilyMismatch);
        }
    }

    let mut seen = HashSet::new();
    let mut routes = Vec::with_capacity(snapshot.routes.len());
    for route in &snapshot.routes {
        if route.targets.is_empty() {
            return Err(CompileError::EmptyTargets);
        }
        let max = route.max_attempts.get();
        if max > u64::from(MAX_ATTEMPTS) {
            return Err(CompileError::MaxAttempts);
        }
        let mut targets = Vec::with_capacity(route.targets.len());
        let mut family = None;
        for target in &route.targets {
            if !(0..=7).contains(&target.position) {
                return Err(CompileError::Position);
            }
            if !(0..=1000).contains(&target.weight) {
                return Err(CompileError::Weight);
            }
            let deployment = deployments
                .get(&target.deployment_id)
                .ok_or(CompileError::MissingDeployment)?;
            if deployment.capability != route.capability {
                return Err(CompileError::CapabilityMismatch);
            }
            match family {
                None => family = Some(deployment.family),
                Some(current) if current != deployment.family => {
                    return Err(CompileError::MixedFamily);
                }
                Some(_) => {}
            }
            targets.push(CompiledTarget {
                deployment_id: target.deployment_id,
                position: target.position as u8,
                weight: target.weight as u32,
            });
        }
        let family = family.ok_or(CompileError::EmptyTargets)?;
        let key = (
            route.project_id,
            route.public_model.as_str(),
            route.capability,
            family,
        );
        if !seen.insert(key) {
            return Err(CompileError::DuplicateRoute);
        }
        routes.push(CompiledRoute {
            project_id: route.project_id,
            public_model: route.public_model.clone(),
            capability: route.capability,
            family,
            strategy: route.strategy,
            max_attempts: max as u8,
            per_try: Duration::from_millis(route.per_try_timeout_ms.get()),
            total: Duration::from_millis(route.total_timeout_ms.get()),
            targets,
        });
    }
    Ok(routes)
}

pub fn find_route<'a>(
    routes: &'a [CompiledRoute],
    project_id: Option<Uuid>,
    model: &str,
    capability: Capability,
    family: DeploymentFamily,
) -> Option<&'a CompiledRoute> {
    routes.iter().find(|route| {
        project_id.is_none_or(|id| route.project_id == id)
            && route.public_model == model
            && route.capability == capability
            && route.family == family
    })
}

/// The first granted project that publishes this model. Order is the key's grant order.
pub fn find_route_in_projects<'a>(
    routes: &'a [CompiledRoute],
    project_ids: &[Uuid],
    model: &str,
    capability: Capability,
    family: DeploymentFamily,
) -> Option<&'a CompiledRoute> {
    project_ids
        .iter()
        .find_map(|project_id| find_route(routes, Some(*project_id), model, capability, family))
}

/// Why a target is or is not eligible for this request.
#[derive(Clone, Copy, Debug)]
pub struct TargetGate {
    pub blocked: bool,
    pub open: bool,
    pub probe_busy: bool,
    pub at_cap: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pick {
    Use(usize),
    Force(usize),
    None,
}

/// `draw` is the weighted ticket. Priority ignores it.
/// `after_position` is the priority cursor. Weighted ignores it.
pub fn choose(
    strategy: RouteStrategy,
    targets: &[CompiledTarget],
    gates: &[TargetGate],
    after_position: Option<u8>,
    draw: u64,
) -> Pick {
    if targets.len() != gates.len() || targets.is_empty() {
        return Pick::None;
    }
    let order = priority_order(targets);
    match strategy {
        RouteStrategy::Priority => {
            let rotated = rotate(&order, targets, after_position);
            if let Some(index) = rotated.into_iter().find(|&index| usable(gates[index])) {
                return Pick::Use(index);
            }
        }
        RouteStrategy::Weighted => {
            let eligible: Vec<usize> = order
                .iter()
                .copied()
                .filter(|&index| usable(gates[index]) && targets[index].weight > 0)
                .collect();
            let total: u64 = eligible
                .iter()
                .map(|&index| u64::from(targets[index].weight))
                .sum();
            if total > 0 {
                let mut ticket = draw % total;
                for index in eligible {
                    let weight = u64::from(targets[index].weight);
                    if ticket < weight {
                        return Pick::Use(index);
                    }
                    ticket -= weight;
                }
            }
        }
    }
    force_or_none(gates, &order)
}

fn usable(gate: TargetGate) -> bool {
    !gate.blocked && !gate.open && !gate.probe_busy && !gate.at_cap
}

fn priority_order(targets: &[CompiledTarget]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..targets.len()).collect();
    order.sort_by(|&left, &right| {
        targets[left]
            .position
            .cmp(&targets[right].position)
            .then(targets[right].weight.cmp(&targets[left].weight))
    });
    order
}

fn rotate(order: &[usize], targets: &[CompiledTarget], after: Option<u8>) -> Vec<usize> {
    let Some(position) = after else {
        return order.to_vec();
    };
    match order
        .iter()
        .position(|&index| targets[index].position > position)
    {
        Some(split) => {
            let mut rotated = order[split..].to_vec();
            rotated.extend_from_slice(&order[..split]);
            rotated
        }
        None => order.to_vec(),
    }
}

fn force_or_none(gates: &[TargetGate], order: &[usize]) -> Pick {
    let active: Vec<usize> = order
        .iter()
        .copied()
        .filter(|&index| !gates[index].blocked)
        .collect();
    if active.is_empty() {
        return Pick::None;
    }
    let all_open = active.iter().all(|&index| gates[index].open);
    let any_probe = active.iter().any(|&index| gates[index].probe_busy);
    if all_open && !any_probe {
        let best = active[0];
        if gates[best].at_cap {
            return Pick::None;
        }
        return Pick::Force(best);
    }
    Pick::None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttemptClass {
    Retry,
    Fallback429,
    Commit,
}

pub fn classify_status(status: u16) -> AttemptClass {
    match status {
        408 | 502 | 503 | 504 => AttemptClass::Retry,
        429 => AttemptClass::Fallback429,
        _ => AttemptClass::Commit,
    }
}

/// `true` when another dial is allowed before any status line is written.
/// `overflow` commits a retryable body that did not fit in 256 KiB.
/// `another_target` is required for a 429. A retryable error may reuse the only target.
pub fn start_another(
    attempts_done: u8,
    max_attempts: u8,
    remaining: Duration,
    class: AttemptClass,
    overflow: bool,
    another_target: bool,
) -> bool {
    if overflow || attempts_done >= max_attempts || remaining < Duration::from_secs(1) {
        return false;
    }
    match class {
        AttemptClass::Commit => false,
        AttemptClass::Retry => true,
        AttemptClass::Fallback429 => another_target,
    }
}

/// The status line is the commit point. After it is written, nothing retries.
pub fn status_line_commits(status_line_written: bool) -> bool {
    status_line_written
}

/// The quoted, escaped JSON string token for a model name.
pub fn model_token(provider_model: &str) -> String {
    let mut quoted = String::from("\"");
    push_escaped(&mut quoted, provider_model);
    quoted.push('"');
    quoted
}

/// Rebuild the JSON string token. The result is a new buffer, including when
/// the provider model happens to be the same length as the public model.
pub fn splice_model(body: &[u8], span: Range<usize>, provider_model: &str) -> Vec<u8> {
    let quoted = model_token(provider_model);
    let mut out = Vec::with_capacity(body.len() - span.len() + quoted.len());
    out.extend_from_slice(&body[..span.start]);
    out.extend_from_slice(quoted.as_bytes());
    out.extend_from_slice(&body[span.end..]);
    out
}

fn push_escaped(out: &mut String, value: &str) {
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BreakerState {
    Closed,
    Open,
    HalfOpen,
}

struct Bucket {
    second: u64,
    attempts: u32,
    failures: u32,
}

/// Per deployment, per process. The clock is the caller's `Instant`.
pub struct Breaker {
    consecutive: u32,
    opened_at: Option<Instant>,
    probe: bool,
    origin: Option<Instant>,
    buckets: [Bucket; WINDOW_SECS as usize],
}

impl Breaker {
    pub fn new() -> Self {
        Self {
            consecutive: 0,
            opened_at: None,
            probe: false,
            origin: None,
            buckets: std::array::from_fn(|_| Bucket {
                second: u64::MAX,
                attempts: 0,
                failures: 0,
            }),
        }
    }

    pub fn state(&self, now: Instant) -> BreakerState {
        match self.opened_at {
            None => BreakerState::Closed,
            Some(opened) if now.saturating_duration_since(opened) >= OPEN_FOR => {
                BreakerState::HalfOpen
            }
            Some(_) => BreakerState::Open,
        }
    }

    pub fn probe_busy(&self) -> bool {
        self.probe
    }

    pub fn begin_probe(&mut self) {
        self.probe = true;
    }

    pub fn cancel_probe(&mut self) {
        self.probe = false;
    }

    pub fn succeed(&mut self, now: Instant) {
        let probing = self.opened_at.is_some();
        self.probe = false;
        self.consecutive = 0;
        self.record(now, false);
        if probing {
            self.opened_at = None;
            return;
        }
        if self.rate_open(now) {
            self.opened_at = Some(now);
        }
    }

    pub fn fail(&mut self, now: Instant) {
        let probing = self.probe;
        self.probe = false;
        self.consecutive = self.consecutive.saturating_add(1);
        self.record(now, true);
        if probing || self.consecutive >= CONSECUTIVE_TRIP || self.rate_open(now) {
            self.opened_at = Some(now);
        }
    }

    fn rate_open(&self, now: Instant) -> bool {
        let (attempts, failures) = self.window(now);
        attempts >= RATE_ATTEMPTS && u64::from(failures) * 2 > u64::from(attempts)
    }

    fn record(&mut self, now: Instant, failure: bool) {
        let origin = *self.origin.get_or_insert(now);
        let second = now.saturating_duration_since(origin).as_secs();
        let slot = (second % WINDOW_SECS) as usize;
        let bucket = &mut self.buckets[slot];
        if bucket.second != second {
            *bucket = Bucket {
                second,
                attempts: 0,
                failures: 0,
            };
        }
        bucket.attempts = bucket.attempts.saturating_add(1);
        if failure {
            bucket.failures = bucket.failures.saturating_add(1);
        }
    }

    fn window(&self, now: Instant) -> (u32, u32) {
        let Some(origin) = self.origin else {
            return (0, 0);
        };
        let second = now.saturating_duration_since(origin).as_secs();
        let mut attempts = 0u32;
        let mut failures = 0u32;
        for bucket in &self.buckets {
            if bucket.second == u64::MAX {
                continue;
            }
            if second.saturating_sub(bucket.second) < WINDOW_SECS {
                attempts = attempts.saturating_add(bucket.attempts);
                failures = failures.saturating_add(bucket.failures);
            }
        }
        (attempts, failures)
    }
}

impl Default for Breaker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan;

    fn target(id: u128, position: u8, weight: u32) -> CompiledTarget {
        CompiledTarget {
            deployment_id: Uuid::from_u128(id),
            position,
            weight,
        }
    }

    fn gate(blocked: bool, open: bool, probe_busy: bool, at_cap: bool) -> TargetGate {
        TargetGate {
            blocked,
            open,
            probe_busy,
            at_cap,
        }
    }

    fn closed() -> TargetGate {
        gate(false, false, false, false)
    }

    fn lcg(state: &mut u64) -> u64 {
        *state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
        *state
    }

    #[test]
    fn weighted_draws_stay_within_two_percent() {
        let targets = [target(1, 0, 1), target(2, 1, 3), target(3, 2, 0)];
        let gates = [closed(), closed(), closed()];
        let mut counts = [0u32; 3];
        let mut state = 0x1234_5678_u64;
        for _ in 0..10_000 {
            let pick = choose(
                RouteStrategy::Weighted,
                &targets,
                &gates,
                Some(0),
                lcg(&mut state),
            );
            match pick {
                Pick::Use(index) => counts[index] += 1,
                other => panic!("unexpected {other:?}"),
            }
        }
        assert_eq!(counts[2], 0);
        let share = |count: u32| count as f64 / 10_000.0;
        assert!((share(counts[0]) - 0.25).abs() < 0.02);
        assert!((share(counts[1]) - 0.75).abs() < 0.02);
    }

    #[test]
    fn priority_cursor_wraps_and_429_does_not_reselect() {
        let targets = [target(1, 0, 1), target(2, 1, 9), target(2, 1, 1)];
        let gates = [closed(), closed(), closed()];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &gates, None, 0),
            Pick::Use(0)
        );
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &gates, Some(0), 0),
            Pick::Use(1)
        );
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &gates, Some(1), 0),
            Pick::Use(0)
        );
        let blocked = [gate(true, false, false, false), closed(), closed()];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &blocked, None, 0),
            Pick::Use(1)
        );
        let only = [gate(true, false, false, false)];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets[..1], &only, None, 0),
            Pick::None
        );
    }

    #[test]
    fn same_position_breaks_ties_by_weight() {
        let targets = [target(1, 0, 1), target(2, 0, 5)];
        let gates = [closed(), closed()];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &gates, None, 0),
            Pick::Use(1)
        );
    }

    #[test]
    fn open_breaker_is_skipped_and_forced_when_every_target_is_open() {
        let targets = [target(1, 1, 1), target(2, 0, 1)];
        let one_open = [gate(false, true, false, false), closed()];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &one_open, None, 0),
            Pick::Use(1)
        );
        let all_open = [
            gate(false, true, false, false),
            gate(false, true, false, false),
        ];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &all_open, None, 0),
            Pick::Force(1)
        );
        let busy = [
            gate(false, true, true, false),
            gate(false, true, false, false),
        ];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &busy, None, 0),
            Pick::None
        );
        let capped = [
            gate(false, true, false, false),
            gate(false, true, false, true),
        ];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &capped, None, 0),
            Pick::None
        );
        let at_cap = [gate(false, false, false, true), closed()];
        assert_eq!(
            choose(RouteStrategy::Priority, &targets, &at_cap, None, 0),
            Pick::Use(1)
        );
    }

    #[test]
    fn attempt_cap_and_status_line_commit() {
        let long = Duration::from_secs(5);
        assert!(start_another(1, 3, long, AttemptClass::Retry, false, true));
        assert!(!start_another(3, 3, long, AttemptClass::Retry, false, true));
        assert!(!start_another(
            1,
            3,
            Duration::from_millis(999),
            AttemptClass::Retry,
            false,
            true
        ));
        assert!(!start_another(
            1,
            3,
            long,
            AttemptClass::Commit,
            false,
            true
        ));
        assert!(!start_another(1, 3, long, AttemptClass::Retry, true, true));
        assert!(!start_another(
            1,
            3,
            long,
            AttemptClass::Fallback429,
            false,
            false
        ));
        assert!(start_another(
            1,
            3,
            long,
            AttemptClass::Fallback429,
            false,
            true
        ));
        assert!(status_line_commits(true));
        assert!(!status_line_commits(false));
        assert_eq!(classify_status(200), AttemptClass::Commit);
        assert_eq!(classify_status(400), AttemptClass::Commit);
        assert_eq!(classify_status(429), AttemptClass::Fallback429);
        assert_eq!(classify_status(503), AttemptClass::Retry);
        assert_eq!(crate::limits::DEPLOYMENT_INFLIGHT, 256);
        assert_eq!(crate::limits::ERROR_BODY_MAX, 256 * 1024);
    }

    #[test]
    fn splice_rebuilds_the_token() {
        let body = br#"{"model":"ab","x":1}"#;
        let scanned = scan(body).unwrap();
        let span = scanned.model_span.unwrap();
        let longer = splice_model(body, span.clone(), "abcd");
        assert_eq!(&longer[..], br#"{"model":"abcd","x":1}"#);
        let same_len = splice_model(body, span.clone(), "zz");
        assert_eq!(&same_len[..], br#"{"model":"zz","x":1}"#);
        assert_ne!(same_len.as_slice(), &body[..]);
        let escaped = splice_model(body, span, "a\"b\\c\n\u{0001}");
        assert_eq!(
            std::str::from_utf8(&escaped).unwrap(),
            "{\"model\":\"a\\\"b\\\\c\\n\\u0001\",\"x\":1}"
        );
    }

    #[test]
    fn breaker_trips_on_five_consecutive_and_on_eleven_of_twenty() {
        let now = Instant::now();
        let mut breaker = Breaker::new();
        for _ in 0..4 {
            breaker.fail(now);
        }
        assert_eq!(breaker.state(now), BreakerState::Closed);
        breaker.fail(now);
        assert_eq!(breaker.state(now), BreakerState::Open);
        assert_eq!(
            breaker.state(now + Duration::from_secs(29)),
            BreakerState::Open
        );
        assert_eq!(
            breaker.state(now + Duration::from_secs(30)),
            BreakerState::HalfOpen
        );

        let mut rate = Breaker::new();
        let fail_then_success = |fails: u32, breaker: &mut Breaker| {
            for _ in 0..fails {
                breaker.fail(now);
            }
            breaker.succeed(now);
        };
        fail_then_success(4, &mut rate);
        fail_then_success(4, &mut rate);
        fail_then_success(2, &mut rate);
        for _ in 0..7 {
            rate.succeed(now);
        }
        assert_eq!(rate.state(now), BreakerState::Closed);
        let mut open = Breaker::new();
        fail_then_success(4, &mut open);
        fail_then_success(4, &mut open);
        fail_then_success(2, &mut open);
        for _ in 0..6 {
            open.succeed(now);
        }
        assert_eq!(open.state(now), BreakerState::Closed);
        open.fail(now);
        assert_eq!(open.state(now), BreakerState::Open);
    }

    #[test]
    fn probe_failure_reopens_and_success_closes_and_429_is_success() {
        let now = Instant::now();
        let mut breaker = Breaker::new();
        for _ in 0..5 {
            breaker.fail(now);
        }
        let later = now + OPEN_FOR;
        assert_eq!(breaker.state(later), BreakerState::HalfOpen);
        breaker.begin_probe();
        assert!(breaker.probe_busy());
        breaker.fail(later);
        assert!(!breaker.probe_busy());
        assert_eq!(breaker.state(later), BreakerState::Open);
        assert_eq!(
            breaker.state(later + Duration::from_secs(29)),
            BreakerState::Open
        );

        let half = later + OPEN_FOR;
        assert_eq!(breaker.state(half), BreakerState::HalfOpen);
        breaker.begin_probe();
        breaker.succeed(half);
        assert_eq!(breaker.state(half), BreakerState::Closed);

        let mut answered = Breaker::new();
        for _ in 0..4 {
            answered.fail(now);
        }
        answered.succeed(now);
        for _ in 0..4 {
            answered.fail(now);
        }
        assert_eq!(answered.state(now), BreakerState::Closed);
    }

    fn snapshot(route_json: &str, deployment_json: &str) -> crate::Snapshot {
        let raw = format!(
            r#"{{
              "schema_major": 1,
              "schema_minor": 0,
              "revision": 1,
              "compiled_at": "2026-12-16T00:00:00Z",
              "organizations": [],
              "teams": [],
              "projects": [],
              "keys": [],
              "credentials": [
                {{
                  "id": "00000000-0000-0000-0000-000000000004",
                  "org_id": "00000000-0000-0000-0000-000000000001",
                  "provider": "openai_compatible",
                  "base_url": "http://127.0.0.1:9/v1",
                  "server_name": "127.0.0.1",
                  "pinned_addr": "127.0.0.1:9",
                  "secret": "k",
                  "anthropic_version_default": null
                }},
                {{
                  "id": "00000000-0000-0000-0000-000000000006",
                  "org_id": "00000000-0000-0000-0000-000000000001",
                  "provider": "anthropic",
                  "base_url": "http://127.0.0.1:9/v1",
                  "server_name": "127.0.0.1",
                  "pinned_addr": "127.0.0.1:9",
                  "secret": "k",
                  "anthropic_version_default": "2023-06-01"
                }}
              ],
              "deployments": [{deployment_json}],
              "routes": [{route_json}],
              "limits": [],
              "prices": []
            }}"#
        );
        serde_json::from_str(&raw).expect("snapshot")
    }

    #[test]
    fn compile_rejects_mixed_family_attempts_position_and_weight() {
        let openai = r#"{"id":"00000000-0000-0000-0000-000000000005","org_id":"00000000-0000-0000-0000-000000000001","credential_id":"00000000-0000-0000-0000-000000000004","provider_model":"m","capability":"text.chat","family":"openai"}"#;
        let anthropic = r#"{"id":"00000000-0000-0000-0000-000000000007","org_id":"00000000-0000-0000-0000-000000000001","credential_id":"00000000-0000-0000-0000-000000000006","provider_model":"m","capability":"text.chat","family":"anthropic"}"#;
        let ok = snapshot(
            r#"{"project_id":"00000000-0000-0000-0000-000000000003","public_model":"m","capability":"text.chat","strategy":"priority","max_attempts":3,"per_try_timeout_ms":1000,"total_timeout_ms":5000,"targets":[{"position":0,"deployment_id":"00000000-0000-0000-0000-000000000005","weight":1}]}"#,
            openai,
        );
        assert!(compile_routes(&ok).is_ok());
        let mixed = snapshot(
            r#"{"project_id":"00000000-0000-0000-0000-000000000003","public_model":"m","capability":"text.chat","strategy":"priority","max_attempts":2,"per_try_timeout_ms":1000,"total_timeout_ms":5000,"targets":[{"position":0,"deployment_id":"00000000-0000-0000-0000-000000000005","weight":1},{"position":1,"deployment_id":"00000000-0000-0000-0000-000000000007","weight":1}]}"#,
            &format!("{openai},{anthropic}"),
        );
        assert_eq!(
            compile_routes(&mixed).unwrap_err(),
            CompileError::MixedFamily
        );
        let attempts = snapshot(
            r#"{"project_id":"00000000-0000-0000-0000-000000000003","public_model":"m","capability":"text.chat","strategy":"priority","max_attempts":4,"per_try_timeout_ms":1000,"total_timeout_ms":5000,"targets":[{"position":0,"deployment_id":"00000000-0000-0000-0000-000000000005","weight":1}]}"#,
            openai,
        );
        assert_eq!(
            compile_routes(&attempts).unwrap_err(),
            CompileError::MaxAttempts
        );
        let position = snapshot(
            r#"{"project_id":"00000000-0000-0000-0000-000000000003","public_model":"m","capability":"text.chat","strategy":"priority","max_attempts":1,"per_try_timeout_ms":1000,"total_timeout_ms":5000,"targets":[{"position":8,"deployment_id":"00000000-0000-0000-0000-000000000005","weight":1}]}"#,
            openai,
        );
        assert_eq!(
            compile_routes(&position).unwrap_err(),
            CompileError::Position
        );
        let weight = snapshot(
            r#"{"project_id":"00000000-0000-0000-0000-000000000003","public_model":"m","capability":"text.chat","strategy":"weighted","max_attempts":1,"per_try_timeout_ms":1000,"total_timeout_ms":5000,"targets":[{"position":0,"deployment_id":"00000000-0000-0000-0000-000000000005","weight":1001}]}"#,
            openai,
        );
        assert_eq!(compile_routes(&weight).unwrap_err(), CompileError::Weight);
    }
}
