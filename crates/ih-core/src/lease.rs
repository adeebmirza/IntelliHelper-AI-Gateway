//! Integer RPM, TPM, and budget leases. The request path never sees a store.
//!
//! An empty local remainder is a deny even when a store would grant more.
//! Only [`Engine::tick`] calls [`Store`].

use chrono::{DateTime, Datelike, Utc};
use parking_lot::Mutex;
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

const REFUND_CAP: usize = 65_536;

pub fn lease_size(limit: u64, replicas: u64) -> u64 {
    let replicas = replicas.max(1);
    (limit / replicas / 6).max(1)
}

/// The lease Lua script, without I/O. `used >= limit` grants nothing.
pub fn lua_grant(used: u64, limit: u64, requested: u64) -> u64 {
    if used >= limit || requested == 0 {
        return 0;
    }
    requested.min(limit - used)
}

pub fn tpm_estimate(
    body_bytes: u64,
    max_completion_tokens: Option<u64>,
    max_tokens: Option<u64>,
) -> u64 {
    let output = max_completion_tokens.or(max_tokens).unwrap_or(256);
    body_bytes / 4 + output
}

pub fn period_day(unix: i64) -> String {
    let stamp = DateTime::<Utc>::from_timestamp(unix, 0).unwrap_or(DateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}",
        stamp.year(),
        stamp.month(),
        stamp.day()
    )
}

pub fn period_month(unix: i64) -> String {
    let stamp = DateTime::<Utc>::from_timestamp(unix, 0).unwrap_or(DateTime::UNIX_EPOCH);
    format!("{:04}-{:02}", stamp.year(), stamp.month())
}

pub fn budget_exceeded_label() -> &'static str {
    "budget_exceeded"
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ScopeKind {
    Org = 0,
    Team = 1,
    Project = 2,
    Key = 3,
}

impl ScopeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Org => "org",
            Self::Team => "team",
            Self::Project => "project",
            Self::Key => "key",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dim {
    Rpm,
    Tpm,
    Day,
    Month,
}

#[derive(Clone, Debug)]
pub struct ScopeSpec {
    pub kind: ScopeKind,
    pub id: String,
    pub rpm: Option<u64>,
    pub tpm: Option<u64>,
    pub day_micro_usd: Option<u64>,
    pub month_micro_usd: Option<u64>,
    pub max_concurrent: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Charge {
    pub org_id: String,
    pub team_id: String,
    pub project_id: String,
    pub key_id: String,
    pub rpm: u64,
    pub tpm: u64,
    pub budget_micro_usd: u64,
    pub price_missing: bool,
    pub now_unix: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Deny {
    Rate { retry_after: u16 },
    Budget,
}

pub struct LimitHold {
    books: Arc<BooksInner>,
    scopes: Vec<(ScopeKind, String)>,
}

impl Drop for LimitHold {
    fn drop(&mut self) {
        for (kind, id) in &self.scopes {
            if let Some(book) = self.books.scopes.get(&(*kind, id.clone())) {
                let mut guard = book.lock();
                guard.concurrent = guard.concurrent.saturating_sub(1);
            }
        }
    }
}

struct BooksInner {
    replicas: u64,
    degraded: AtomicBool,
    scopes: HashMap<(ScopeKind, String), Arc<Mutex<ScopeState>>>,
    shared: Arc<SharedLive>,
    overshoot: AtomicU64,
    rollup_reads: AtomicU64,
}

/// Refunds and the budget latch outlive one published generation. In-flight
/// requests still hold the previous books, and their refunds have to reach
/// the lease task after the swap.
struct SharedLive {
    refunds: Mutex<VecDeque<Refund>>,
    budget_blocked: AtomicBool,
    dropped_deltas: AtomicU64,
}

struct ScopeState {
    rpm_limit: Option<u64>,
    tpm_limit: Option<u64>,
    day_limit: Option<u64>,
    month_limit: Option<u64>,
    max_concurrent: Option<u32>,
    concurrent: u32,
    rpm: Counter,
    tpm: Counter,
    day: Counter,
    month: Counter,
}

#[derive(Clone)]
struct Counter {
    period: String,
    remaining: u64,
    last_grant: u64,
    local_used: u64,
    pending: u64,
}

impl Counter {
    fn fresh() -> Self {
        Self {
            period: String::new(),
            remaining: 0,
            last_grant: 0,
            local_used: 0,
            pending: 0,
        }
    }

    fn roll(&mut self, period: &str) {
        if self.period != period {
            *self = Self::fresh();
            self.period = period.to_string();
        }
    }
}

#[derive(Clone)]
struct Refund {
    kind: ScopeKind,
    id: String,
    dim: Dim,
    period: String,
    amount: u64,
}

#[derive(Clone, Debug)]
pub struct StoreDown;

pub trait Store: Send {
    fn grant(
        &mut self,
        key: &str,
        limit: u64,
        requested: u64,
        ttl_secs: u64,
    ) -> Result<u64, StoreDown>;
    fn add(&mut self, key: &str, delta: i64, ttl_secs: u64) -> Result<u64, StoreDown>;
    fn get(&mut self, key: &str) -> Result<u64, StoreDown>;
    fn exists(&mut self, key: &str) -> Result<bool, StoreDown>;
    fn setnx(&mut self, key: &str, value: u64, ttl_secs: u64) -> Result<bool, StoreDown>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SeedRead {
    Sum(u64),
    Unreadable,
}

#[derive(Clone)]
pub struct Books {
    inner: Arc<BooksInner>,
}

impl Books {
    pub fn from_specs(replicas: u64, specs: Vec<ScopeSpec>, degraded: bool) -> Self {
        Self::from_specs_sharing(replicas, specs, degraded, None)
    }

    /// Carry counters, concurrency, and the refund queue from `previous`.
    /// A lower limit caps grants already copied. Requests still holding the
    /// previous books mutate the same scope state.
    pub fn from_specs_sharing(
        replicas: u64,
        specs: Vec<ScopeSpec>,
        degraded: bool,
        previous: Option<&Books>,
    ) -> Self {
        let mut scopes = HashMap::new();
        for spec in specs {
            let key = (spec.kind, spec.id.clone());
            if let Some(shared) = previous.and_then(|books| books.inner.scopes.get(&key).cloned()) {
                {
                    let mut guard = shared.lock();
                    guard.rpm_limit = spec.rpm;
                    guard.tpm_limit = spec.tpm;
                    guard.day_limit = spec.day_micro_usd;
                    guard.month_limit = spec.month_micro_usd;
                    guard.max_concurrent = spec.max_concurrent;
                    cap_grant(&mut guard.rpm, spec.rpm);
                    cap_grant(&mut guard.tpm, spec.tpm);
                    cap_grant(&mut guard.day, spec.day_micro_usd);
                    cap_grant(&mut guard.month, spec.month_micro_usd);
                }
                scopes.insert(key, shared);
            } else {
                scopes.insert(
                    key,
                    Arc::new(Mutex::new(ScopeState {
                        rpm_limit: spec.rpm,
                        tpm_limit: spec.tpm,
                        day_limit: spec.day_micro_usd,
                        month_limit: spec.month_micro_usd,
                        max_concurrent: spec.max_concurrent,
                        concurrent: 0,
                        rpm: Counter::fresh(),
                        tpm: Counter::fresh(),
                        day: Counter::fresh(),
                        month: Counter::fresh(),
                    })),
                );
            }
        }
        Self {
            inner: Arc::new(BooksInner {
                replicas: replicas.max(1),
                degraded: AtomicBool::new(degraded),
                scopes,
                shared: previous
                    .map(|books| Arc::clone(&books.inner.shared))
                    .unwrap_or_else(|| {
                        Arc::new(SharedLive {
                            refunds: Mutex::new(VecDeque::new()),
                            budget_blocked: AtomicBool::new(false),
                            dropped_deltas: AtomicU64::new(0),
                        })
                    }),
                overshoot: AtomicU64::new(0),
                rollup_reads: AtomicU64::new(0),
            }),
        }
    }

    pub fn degraded(&self) -> bool {
        self.inner.degraded.load(Ordering::Relaxed)
    }

    pub fn set_degraded(&self, degraded: bool) {
        self.inner.degraded.store(degraded, Ordering::Relaxed);
    }

    pub fn rollup_reads(&self) -> u64 {
        self.inner.rollup_reads.load(Ordering::Relaxed)
    }

    pub fn dropped_deltas(&self) -> u64 {
        self.inner.shared.dropped_deltas.load(Ordering::Relaxed)
    }

    pub fn overshoot(&self) -> u64 {
        self.inner.overshoot.load(Ordering::Relaxed)
    }

    pub fn admit(&self, charge: &Charge) -> Result<Option<LimitHold>, Deny> {
        let mut keys = Vec::new();
        for (kind, id) in [
            (ScopeKind::Org, charge.org_id.as_str()),
            (ScopeKind::Team, charge.team_id.as_str()),
            (ScopeKind::Project, charge.project_id.as_str()),
            (ScopeKind::Key, charge.key_id.as_str()),
        ] {
            let key = (kind, id.to_string());
            if self.inner.scopes.contains_key(&key) {
                keys.push(key);
            }
        }
        keys.sort_by_key(|(kind, _)| *kind);
        if recording() {
            record(&keys);
        }
        if keys.is_empty() {
            return Ok(None);
        }
        let mut guards: Vec<_> = keys
            .iter()
            .map(|key| self.inner.scopes.get(key).expect("scope").lock())
            .collect();
        let window = (charge.now_unix.max(0) as u64) / 60;
        let day = period_day(charge.now_unix);
        let month = period_month(charge.now_unix);
        for guard in &mut guards {
            guard.rpm.roll(&window.to_string());
            guard.tpm.roll(&window.to_string());
            guard.day.roll(&day);
            guard.month.roll(&month);
        }
        let retry_after = retry_after(charge.now_unix);
        if guards
            .iter()
            .any(|guard| guard.tpm_limit.is_some_and(|limit| charge.tpm > limit))
        {
            return Err(Deny::Rate { retry_after });
        }
        let budget_applies = guards
            .iter()
            .any(|guard| guard.day_limit.is_some() || guard.month_limit.is_some());
        if budget_applies
            && (charge.price_missing
                || (charge.budget_micro_usd > 0
                    && self.inner.shared.budget_blocked.load(Ordering::Relaxed)))
        {
            return Err(Deny::Budget);
        }
        let degraded = self.degraded();
        let replicas = self.inner.replicas;
        if !fits(&guards, charge, degraded, replicas) {
            let budget_short = budget_short(&guards, charge);
            if budget_short {
                return Err(Deny::Budget);
            }
            return Err(Deny::Rate { retry_after });
        }
        let mut held = Vec::new();
        for guard in &mut guards {
            let rpm_limit = guard.rpm_limit;
            let tpm_limit = guard.tpm_limit;
            let day_limit = guard.day_limit;
            let month_limit = guard.month_limit;
            commit_counter(
                &mut guard.rpm,
                rpm_limit,
                charge.rpm,
                degraded,
                replicas,
                true,
            );
            commit_counter(
                &mut guard.tpm,
                tpm_limit,
                charge.tpm,
                degraded,
                replicas,
                true,
            );
            commit_counter(
                &mut guard.day,
                day_limit,
                charge.budget_micro_usd,
                degraded,
                replicas,
                false,
            );
            commit_counter(
                &mut guard.month,
                month_limit,
                charge.budget_micro_usd,
                degraded,
                replicas,
                false,
            );
            if let Some(limit) = guard.max_concurrent {
                if guard.concurrent < limit {
                    guard.concurrent += 1;
                }
            }
        }
        for (index, guard) in guards.iter().enumerate() {
            if guard.max_concurrent.is_some() {
                held.push(keys[index].clone());
            }
        }
        drop(guards);
        if held.is_empty() {
            return Ok(None);
        }
        Ok(Some(LimitHold {
            books: Arc::clone(&self.inner),
            scopes: held,
        }))
    }

    pub fn enqueue_refund(&self, kind: ScopeKind, id: &str, dim: Dim, period: &str, amount: u64) {
        if amount == 0 {
            return;
        }
        let mut queue = self.inner.shared.refunds.lock();
        if queue.len() >= REFUND_CAP {
            match dim {
                Dim::Day | Dim::Month => self
                    .inner
                    .shared
                    .budget_blocked
                    .store(true, Ordering::Relaxed),
                Dim::Rpm | Dim::Tpm => {
                    self.inner
                        .shared
                        .dropped_deltas
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            return;
        }
        queue.push_back(Refund {
            kind,
            id: id.to_string(),
            dim,
            period: period.to_string(),
            amount,
        });
    }
}

fn fits<T: std::ops::Deref<Target = ScopeState>>(
    guards: &[T],
    charge: &Charge,
    degraded: bool,
    replicas: u64,
) -> bool {
    guards.iter().all(|guard| {
        can_take(
            &guard.rpm,
            guard.rpm_limit,
            charge.rpm,
            degraded,
            replicas,
            true,
        ) && can_take(
            &guard.tpm,
            guard.tpm_limit,
            charge.tpm,
            degraded,
            replicas,
            true,
        ) && can_take(
            &guard.day,
            guard.day_limit,
            charge.budget_micro_usd,
            degraded,
            replicas,
            false,
        ) && can_take(
            &guard.month,
            guard.month_limit,
            charge.budget_micro_usd,
            degraded,
            replicas,
            false,
        ) && guard
            .max_concurrent
            .is_none_or(|limit| guard.concurrent < limit)
    })
}

fn budget_short<T: std::ops::Deref<Target = ScopeState>>(guards: &[T], charge: &Charge) -> bool {
    if charge.budget_micro_usd == 0 {
        return false;
    }
    guards.iter().any(|guard| {
        !can_take(
            &guard.day,
            guard.day_limit,
            charge.budget_micro_usd,
            true,
            1,
            false,
        ) || !can_take(
            &guard.month,
            guard.month_limit,
            charge.budget_micro_usd,
            true,
            1,
            false,
        )
    })
}

fn can_take(
    counter: &Counter,
    limit: Option<u64>,
    amount: u64,
    degraded: bool,
    replicas: u64,
    allow_local: bool,
) -> bool {
    let Some(limit) = limit else {
        return true;
    };
    if amount == 0 {
        return true;
    }
    if counter.remaining >= amount {
        return true;
    }
    if counter.remaining > 0 {
        return false;
    }
    allow_local && degraded && replicas == 1 && counter.local_used.saturating_add(amount) <= limit
}

fn commit_counter(
    counter: &mut Counter,
    limit: Option<u64>,
    amount: u64,
    degraded: bool,
    replicas: u64,
    allow_local: bool,
) {
    let Some(limit) = limit else {
        return;
    };
    if amount == 0 {
        return;
    }
    if counter.remaining >= amount {
        counter.remaining -= amount;
        return;
    }
    if allow_local
        && degraded
        && replicas == 1
        && counter.local_used.saturating_add(amount) <= limit
    {
        counter.local_used += amount;
        counter.pending += amount;
    }
}

fn retry_after(unix: i64) -> u16 {
    let used = (unix.max(0) as u64) % 60;
    (60 - used).max(1) as u16
}

thread_local! {
    static TRACE: RefCell<Option<Vec<ScopeKind>>> = const { RefCell::new(None) };
}

fn recording() -> bool {
    TRACE.with(|slot| slot.borrow().is_some())
}

fn record(keys: &[(ScopeKind, String)]) {
    TRACE.with(|slot| {
        if let Some(trace) = slot.borrow_mut().as_mut() {
            trace.extend(keys.iter().map(|(kind, _)| *kind));
        }
    });
}

#[allow(dead_code)]
pub fn with_lock_trace<T>(f: impl FnOnce() -> T) -> (T, Vec<ScopeKind>) {
    TRACE.with(|slot| *slot.borrow_mut() = Some(Vec::new()));
    let value = f();
    let trace = TRACE.with(|slot| slot.borrow_mut().take().unwrap_or_default());
    (value, trace)
}

type SeedFn = Box<dyn FnMut(&str) -> SeedRead + Send>;

pub struct Engine<S> {
    books: Books,
    store: S,
    seed: Option<SeedFn>,
    seed_calls: u64,
}

impl<S: Store> Engine<S> {
    pub fn new(books: Books, store: S) -> Self {
        Self {
            books,
            store,
            seed: None,
            seed_calls: 0,
        }
    }

    pub fn set_seed<F>(&mut self, seed: F)
    where
        F: FnMut(&str) -> SeedRead + Send + 'static,
    {
        self.seed = Some(Box::new(seed));
    }

    pub fn seed_calls(&self) -> u64 {
        self.seed_calls
    }

    pub fn books(&self) -> &Books {
        &self.books
    }

    pub fn set_books(&mut self, books: Books) {
        if Arc::ptr_eq(&self.books.inner, &books.inner) {
            return;
        }
        if Arc::ptr_eq(&self.books.inner.shared, &books.inner.shared) {
            self.books = books;
            return;
        }
        {
            let moved = {
                let mut from = self.books.inner.shared.refunds.lock();
                from.drain(..).collect::<Vec<_>>()
            };
            let mut into = books.inner.shared.refunds.lock();
            into.extend(moved);
        }
        if self
            .books
            .inner
            .shared
            .budget_blocked
            .load(Ordering::Relaxed)
        {
            books
                .inner
                .shared
                .budget_blocked
                .store(true, Ordering::Relaxed);
        }
        let dropped = self
            .books
            .inner
            .shared
            .dropped_deltas
            .load(Ordering::Relaxed);
        books
            .inner
            .shared
            .dropped_deltas
            .fetch_add(dropped, Ordering::Relaxed);
        for (key, old) in &self.books.inner.scopes {
            let Some(next) = books.inner.scopes.get(key) else {
                continue;
            };
            if Arc::ptr_eq(old, next) {
                continue;
            }
            let carried = {
                let src = old.lock();
                (
                    src.rpm.clone(),
                    src.tpm.clone(),
                    src.day.clone(),
                    src.month.clone(),
                    src.concurrent,
                )
            };
            let mut dst = next.lock();
            let limits = (dst.rpm_limit, dst.tpm_limit, dst.day_limit, dst.month_limit);
            copy_counter(&carried.0, &mut dst.rpm, limits.0);
            copy_counter(&carried.1, &mut dst.tpm, limits.1);
            copy_counter(&carried.2, &mut dst.day, limits.2);
            copy_counter(&carried.3, &mut dst.month, limits.3);
            dst.concurrent = carried.4;
        }
        self.books = books;
    }

    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    pub fn tick(&mut self, now: i64) {
        let refunds = {
            let mut queue = self.books.inner.shared.refunds.lock();
            queue.drain(..).collect::<Vec<_>>()
        };
        if self.flush_refunds(now, refunds).is_err() {
            self.books.set_degraded(true);
            return;
        }
        if self.reconcile().is_err() || self.refill(now).is_err() {
            self.books.set_degraded(true);
            return;
        }
        self.books.set_degraded(false);
        self.books
            .inner
            .shared
            .budget_blocked
            .store(false, Ordering::Relaxed);
    }

    fn flush_refunds(&mut self, now: i64, refunds: Vec<Refund>) -> Result<(), StoreDown> {
        let window = ((now.max(0) as u64) / 60).to_string();
        let mut rest = std::collections::VecDeque::from(refunds);
        while let Some(refund) = rest.pop_front() {
            if matches!(refund.dim, Dim::Rpm | Dim::Tpm) && refund.period != window {
                continue;
            }
            let Some(book) = self
                .books
                .inner
                .scopes
                .get(&(refund.kind, refund.id.clone()))
            else {
                continue;
            };
            let (keep, surplus) = {
                let mut guard = book.lock();
                let counter = counter_mut(&mut guard, refund.dim);
                let room = counter.last_grant.saturating_sub(counter.remaining);
                let keep = refund.amount.min(room);
                counter.remaining += keep;
                (keep, refund.amount - keep)
            };
            if surplus == 0 {
                continue;
            }
            let key = redis_key(refund.kind, &refund.id, refund.dim, &refund.period);
            if self
                .store
                .add(&key, -(surplus as i64), ttl(refund.dim, now))
                .is_err()
            {
                if let Some(book) = self
                    .books
                    .inner
                    .scopes
                    .get(&(refund.kind, refund.id.clone()))
                {
                    let mut guard = book.lock();
                    let counter = counter_mut(&mut guard, refund.dim);
                    counter.remaining = counter.remaining.saturating_sub(keep);
                }
                let mut prefix = std::collections::VecDeque::new();
                prefix.push_back(refund);
                prefix.append(&mut rest);
                let mut queue = self.books.inner.shared.refunds.lock();
                while let Some(item) = prefix.pop_back() {
                    queue.push_front(item);
                }
                return Err(StoreDown);
            }
        }
        Ok(())
    }

    fn reconcile(&mut self) -> Result<(), StoreDown> {
        let keys: Vec<_> = self.books.inner.scopes.keys().cloned().collect();
        for key in keys {
            let pending = {
                let book = self.books.inner.scopes.get(&key).expect("scope");
                let guard = book.lock();
                (
                    guard.rpm.pending,
                    guard.rpm.period.clone(),
                    guard.tpm.pending,
                    guard.tpm.period.clone(),
                )
            };
            if pending.0 > 0 {
                let redis = redis_key(key.0, &key.1, Dim::Rpm, &pending.1);
                self.store.add(&redis, pending.0 as i64, 65)?;
                let mut guard = self.books.inner.scopes.get(&key).expect("scope").lock();
                guard.rpm.pending = 0;
            }
            if pending.2 > 0 {
                let redis = redis_key(key.0, &key.1, Dim::Tpm, &pending.3);
                self.store.add(&redis, pending.2 as i64, 65)?;
                let mut guard = self.books.inner.scopes.get(&key).expect("scope").lock();
                guard.tpm.pending = 0;
            }
        }
        Ok(())
    }

    fn refill(&mut self, now: i64) -> Result<(), StoreDown> {
        let keys: Vec<_> = self.books.inner.scopes.keys().cloned().collect();
        for key in keys {
            self.refill_one(now, key)?;
        }
        Ok(())
    }

    fn refill_one(&mut self, now: i64, key: (ScopeKind, String)) -> Result<(), StoreDown> {
        let window = ((now.max(0) as u64) / 60).to_string();
        let day = period_day(now);
        let month = period_month(now);
        let plan = {
            let guard = self.books.inner.scopes.get(&key).expect("scope").lock();
            [
                plan_line(&guard.rpm, guard.rpm_limit, Dim::Rpm, &window),
                plan_line(&guard.tpm, guard.tpm_limit, Dim::Tpm, &window),
                plan_line(&guard.day, guard.day_limit, Dim::Day, &day),
                plan_line(&guard.month, guard.month_limit, Dim::Month, &month),
            ]
        };
        let replicas = self.books.inner.replicas;
        for (dim, limit, period, remaining) in plan {
            let Some(limit) = limit else {
                continue;
            };
            if remaining > 0 {
                continue;
            }
            let requested = lease_size(limit, replicas);
            let redis = redis_key(key.0, &key.1, dim, &period);
            if matches!(dim, Dim::Day | Dim::Month) {
                match self.store.exists(&redis)? {
                    true => {}
                    false => {
                        if let Some(seed) = self.seed.as_mut() {
                            self.seed_calls += 1;
                            match seed(&redis) {
                                SeedRead::Unreadable => continue,
                                SeedRead::Sum(sum) => {
                                    self.store.setnx(&redis, sum, ttl(dim, now))?;
                                }
                            }
                        }
                    }
                }
            }
            let granted = self.store.grant(&redis, limit, requested, ttl(dim, now))?;
            if granted == 0 {
                continue;
            }
            let mut guard = self.books.inner.scopes.get(&key).expect("scope").lock();
            let counter = counter_mut(&mut guard, dim);
            counter.period = period;
            counter.remaining = counter.remaining.saturating_add(granted);
            counter.last_grant = granted;
        }
        Ok(())
    }
}

fn plan_line(
    counter: &Counter,
    limit: Option<u64>,
    dim: Dim,
    period: &str,
) -> (Dim, Option<u64>, String, u64) {
    let remaining = if counter.period == period {
        counter.remaining
    } else {
        0
    };
    (dim, limit, period.to_string(), remaining)
}

fn copy_counter(src: &Counter, dst: &mut Counter, limit: Option<u64>) {
    dst.period = src.period.clone();
    dst.remaining = src.remaining;
    dst.last_grant = src.last_grant;
    dst.local_used = src.local_used;
    dst.pending = src.pending;
    cap_grant(dst, limit);
}

fn cap_grant(counter: &mut Counter, limit: Option<u64>) {
    let Some(limit) = limit else {
        return;
    };
    counter.remaining = counter.remaining.min(limit);
    counter.last_grant = counter.last_grant.min(limit);
}

fn counter_mut(guard: &mut ScopeState, dim: Dim) -> &mut Counter {
    match dim {
        Dim::Rpm => &mut guard.rpm,
        Dim::Tpm => &mut guard.tpm,
        Dim::Day => &mut guard.day,
        Dim::Month => &mut guard.month,
    }
}

fn redis_key(kind: ScopeKind, id: &str, dim: Dim, period: &str) -> String {
    match dim {
        Dim::Rpm => format!("rl:rpm:{period}:{}:{id}", kind.as_str()),
        Dim::Tpm => format!("rl:tpm:{period}:{}:{id}", kind.as_str()),
        Dim::Day => format!("budget:day:{period}:{}:{id}", kind.as_str()),
        Dim::Month => format!("budget:month:{period}:{}:{id}", kind.as_str()),
    }
}

fn ttl(dim: Dim, now: i64) -> u64 {
    match dim {
        Dim::Rpm | Dim::Tpm => 65,
        Dim::Day => {
            let now = now.max(0) as u64;
            let end = (now / 86_400 + 1) * 86_400;
            end.saturating_sub(now) + 48 * 3_600
        }
        Dim::Month => 40 * 86_400,
    }
}

#[derive(Clone)]
pub struct MemoryStore {
    inner: Arc<Mutex<MemInner>>,
}

struct MemEntry {
    value: u64,
    expires: Option<std::time::Instant>,
}

struct MemInner {
    values: HashMap<String, MemEntry>,
    down: bool,
}

impl MemInner {
    fn sweep(&mut self, now: std::time::Instant) {
        self.values.retain(|_, entry| match entry.expires {
            Some(expires) => now < expires,
            None => true,
        });
    }

    fn live(&mut self, key: &str) -> Option<&mut MemEntry> {
        let now = std::time::Instant::now();
        if self.values.len() > 1024 {
            self.sweep(now);
        }
        let expired = self
            .values
            .get(key)
            .is_some_and(|entry| entry.expires.is_some_and(|expires| now >= expires));
        if expired {
            self.values.remove(key);
        }
        self.values.get_mut(key)
    }
}

impl MemoryStore {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(MemInner {
                values: HashMap::new(),
                down: false,
            })),
        }
    }

    pub fn set_down(&self, down: bool) {
        self.inner.lock().down = down;
    }

    pub fn get_shared(&self, key: &str) -> u64 {
        let mut inner = self.inner.lock();
        inner.live(key).map(|entry| entry.value).unwrap_or(0)
    }
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl Store for MemoryStore {
    fn grant(
        &mut self,
        key: &str,
        limit: u64,
        requested: u64,
        ttl_secs: u64,
    ) -> Result<u64, StoreDown> {
        let mut inner = self.inner.lock();
        if inner.down {
            return Err(StoreDown);
        }
        let used = inner.live(key).map(|entry| entry.value).unwrap_or(0);
        let granted = lua_grant(used, limit, requested);
        if granted > 0 {
            let next = used + granted;
            if let Some(entry) = inner.values.get_mut(key) {
                entry.value = next;
            } else {
                inner.values.insert(
                    key.to_string(),
                    MemEntry {
                        value: next,
                        expires: expiry(ttl_secs),
                    },
                );
            }
        }
        Ok(granted)
    }

    fn add(&mut self, key: &str, delta: i64, ttl_secs: u64) -> Result<u64, StoreDown> {
        let mut inner = self.inner.lock();
        if inner.down {
            return Err(StoreDown);
        }
        let used = inner.live(key).map(|entry| entry.value).unwrap_or(0);
        let next = if delta >= 0 {
            used.saturating_add(delta as u64)
        } else {
            used.saturating_sub(delta.unsigned_abs())
        };
        if let Some(entry) = inner.values.get_mut(key) {
            entry.value = next;
        } else {
            inner.values.insert(
                key.to_string(),
                MemEntry {
                    value: next,
                    expires: expiry(ttl_secs),
                },
            );
        }
        Ok(next)
    }

    fn get(&mut self, key: &str) -> Result<u64, StoreDown> {
        let mut inner = self.inner.lock();
        if inner.down {
            return Err(StoreDown);
        }
        Ok(inner.live(key).map(|entry| entry.value).unwrap_or(0))
    }

    fn exists(&mut self, key: &str) -> Result<bool, StoreDown> {
        let mut inner = self.inner.lock();
        if inner.down {
            return Err(StoreDown);
        }
        Ok(inner.live(key).is_some())
    }

    fn setnx(&mut self, key: &str, value: u64, ttl_secs: u64) -> Result<bool, StoreDown> {
        let mut inner = self.inner.lock();
        if inner.down {
            return Err(StoreDown);
        }
        if inner.live(key).is_some() {
            return Ok(false);
        }
        inner.values.insert(
            key.to_string(),
            MemEntry {
                value,
                expires: expiry(ttl_secs),
            },
        );
        Ok(true)
    }
}

fn expiry(ttl_secs: u64) -> Option<std::time::Instant> {
    Some(std::time::Instant::now() + std::time::Duration::from_secs(ttl_secs))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn org_rpm(rpm: u64) -> Books {
        Books::from_specs(
            2,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(rpm),
                tpm: None,
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
        )
    }

    fn charge(now: i64) -> Charge {
        Charge {
            org_id: "org".into(),
            team_id: "team".into(),
            project_id: "project".into(),
            key_id: "key".into(),
            rpm: 1,
            tpm: 0,
            budget_micro_usd: 0,
            price_missing: false,
            now_unix: now,
        }
    }

    #[test]
    fn a_zero_ttl_does_not_keep_the_counter() {
        let mut store = MemoryStore::new();
        assert_eq!(store.grant("k", 10, 4, 0).unwrap(), 4);
        assert_eq!(store.get("k").unwrap(), 0);
    }

    #[test]
    fn a_budget_deny_latch_clears_once_refunds_flush() {
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: None,
                tpm: None,
                day_micro_usd: Some(1_000_000),
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
        );
        let mut engine = Engine::new(books.clone(), MemoryStore::new());
        let now = 1_700_000_000;
        engine.tick(now);
        for _ in 0..REFUND_CAP {
            books.enqueue_refund(ScopeKind::Org, "org", Dim::Day, "2023-11-14", 1);
        }
        books.enqueue_refund(ScopeKind::Org, "org", Dim::Day, "2023-11-14", 1);
        let mut request = charge(now);
        request.budget_micro_usd = 1;
        assert!(matches!(books.admit(&request), Err(Deny::Budget)));
        engine.tick(now);
        assert!(books.admit(&request).is_ok());
    }

    #[test]
    fn a_lower_limit_caps_carried_grants_and_keeps_concurrency() {
        let now = 1_700_000_000;
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(60),
                tpm: None,
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: Some(1),
            }],
            false,
        );
        let mut engine = Engine::new(books.clone(), MemoryStore::new());
        engine.tick(now);
        let hold = books.admit(&charge(now)).unwrap();
        assert!(hold.is_some());
        let next = Books::from_specs_sharing(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(60),
                tpm: None,
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: Some(1),
            }],
            false,
            Some(&books),
        );
        assert!(matches!(next.admit(&charge(now)), Err(Deny::Rate { .. })));
        drop(hold);
        let capped = Books::from_specs_sharing(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(2),
                tpm: None,
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
            Some(&next),
        );
        engine.set_books(capped.clone());
        assert!(capped.admit(&charge(now)).is_ok());
        assert!(capped.admit(&charge(now)).is_ok());
        assert!(matches!(books.admit(&charge(now)), Err(Deny::Rate { .. })));
    }

    #[test]
    fn a_refund_enqueued_on_the_previous_books_still_flushes() {
        let now = 1_700_000_000;
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: None,
                tpm: None,
                day_micro_usd: Some(1_000_000),
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
        );
        let mut engine = Engine::new(books.clone(), MemoryStore::new());
        engine.tick(now);
        let next = Books::from_specs_sharing(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: None,
                tpm: None,
                day_micro_usd: Some(1_000_000),
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
            Some(&books),
        );
        engine.set_books(next.clone());
        for _ in 0..REFUND_CAP {
            books.enqueue_refund(ScopeKind::Org, "org", Dim::Day, "2023-11-14", 1);
        }
        books.enqueue_refund(ScopeKind::Org, "org", Dim::Day, "2023-11-14", 1);
        let mut request = charge(now);
        request.budget_micro_usd = 1;
        assert!(matches!(next.admit(&request), Err(Deny::Budget)));
        engine.tick(now);
        assert!(next.admit(&request).is_ok());
    }

    #[test]
    fn lease_math_is_integer() {
        assert_eq!(lease_size(60, 2), 5);
        assert_eq!(lease_size(5, 1), 1);
        assert_eq!(lua_grant(9_000_000, 10_000_000, 1_666_666), 1_000_000);
        assert_eq!(tpm_estimate(8, None, None), 2 + 256);
        assert_eq!(tpm_estimate(4, Some(10), Some(99)), 1 + 10);
    }

    #[test]
    fn estimate_above_the_tpm_limit_is_not_clamped() {
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: None,
                tpm: Some(10),
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: None,
            }],
            true,
        );
        let mut request = charge(1_700_000_000);
        request.rpm = 0;
        request.tpm = 11;
        assert!(matches!(books.admit(&request), Err(Deny::Rate { .. })));
    }

    #[test]
    fn empty_local_lease_denies_without_calling_a_store() {
        let books = org_rpm(60);
        let mut yes = MemoryStore::new();
        let key = "rl:rpm:28333333:org:org";
        assert_eq!(yes.grant(key, 60, 5, 65).unwrap(), 5);
        assert!(matches!(
            books.admit(&charge(1_700_000_000)),
            Err(Deny::Rate { .. })
        ));
        assert_eq!(yes.get(key).unwrap(), 5);
    }

    #[test]
    fn locks_run_org_then_team_then_project_then_key() {
        let books = Books::from_specs(
            1,
            vec![
                spec(ScopeKind::Key, "key"),
                spec(ScopeKind::Org, "org"),
                spec(ScopeKind::Project, "project"),
                spec(ScopeKind::Team, "team"),
            ],
            true,
        );
        let (_result, trace) = with_lock_trace(|| books.admit(&charge(1_700_000_000)));
        assert_eq!(
            trace,
            vec![
                ScopeKind::Org,
                ScopeKind::Team,
                ScopeKind::Project,
                ScopeKind::Key
            ]
        );
    }

    fn spec(kind: ScopeKind, id: &str) -> ScopeSpec {
        ScopeSpec {
            kind,
            id: id.into(),
            rpm: Some(100),
            tpm: None,
            day_micro_usd: None,
            month_micro_usd: None,
            max_concurrent: None,
        }
    }

    #[test]
    fn two_replicas_spend_only_the_grant_after_redis_stops() {
        let store = MemoryStore::new();
        let mut left = Engine::new(org_rpm(60), store.clone());
        let mut right = Engine::new(org_rpm(60), store.clone());
        let now = 1_700_000_000;
        left.tick(now);
        right.tick(now);
        store.set_down(true);
        left.books.set_degraded(true);
        right.books.set_degraded(true);
        let mut admits = 0u64;
        for engine in [&left, &right] {
            let mut local = 0u64;
            while engine.books.admit(&charge(now)).is_ok() {
                local += 1;
                admits += 1;
                assert!(local <= 5);
            }
            assert_eq!(local, 5);
        }
        assert_eq!(admits, 10);
        assert_ne!(admits, 120);
        assert_eq!(left.books.rollup_reads(), 0);
    }

    #[test]
    fn one_replica_admits_the_full_rpm_locally_when_redis_is_down() {
        let books = Books::from_specs(1, vec![spec(ScopeKind::Org, "org")], true);
        let mut admitted = 0u64;
        let now = 1_700_000_000;
        while books.admit(&charge(now)).is_ok() {
            admitted += 1;
        }
        assert_eq!(admitted, 100);
        assert!(books.degraded());
    }

    #[test]
    fn budget_remainder_fails_closed_for_one_and_two_replicas() {
        for replicas in [1, 2] {
            let books = Books::from_specs(
                replicas,
                vec![ScopeSpec {
                    kind: ScopeKind::Org,
                    id: "org".into(),
                    rpm: None,
                    tpm: None,
                    day_micro_usd: Some(10_000_000),
                    month_micro_usd: None,
                    max_concurrent: None,
                }],
                true,
            );
            let mut request = charge(1_700_000_000);
            request.rpm = 0;
            request.budget_micro_usd = 1;
            assert!(matches!(books.admit(&request), Err(Deny::Budget)));
            assert_eq!(books.rollup_reads(), 0);
        }
    }

    #[test]
    fn restart_observes_the_redis_counter() {
        let store = MemoryStore::new();
        let now = 1_700_000_000;
        let key = format!("budget:day:{}:org:org", period_day(now));
        let mut seeded = store.clone();
        assert_eq!(
            seeded.grant(&key, 10_000_000, 9_000_000, 86_400).unwrap(),
            9_000_000
        );
        let mut restarted = Engine::new(budget_books(1), store.clone());
        restarted.tick(now);
        assert_eq!(restarted.store_mut().get(&key).unwrap(), 10_000_000);
    }

    #[test]
    fn refund_on_one_node_increases_the_other_nodes_grant() {
        let store = MemoryStore::new();
        let now = 1_700_000_000;
        let key = format!("budget:day:{}:org:org", period_day(now));
        let mut seeded = store.clone();
        seeded.grant(&key, 10_000_000, 9_999_000, 86_400).unwrap();
        let mut node_a = Engine::new(budget_books(2), store.clone());
        let mut node_b = Engine::new(budget_books(2), store);
        node_a.tick(now);
        assert_eq!(node_a.store_mut().get(&key).unwrap(), 10_000_000);
        node_a
            .books
            .enqueue_refund(ScopeKind::Org, "org", Dim::Day, &period_day(now), 100);
        node_a.tick(now);
        assert_eq!(node_a.store_mut().get(&key).unwrap(), 9_999_900);
        node_b.tick(now);
        assert_eq!(node_b.store_mut().get(&key).unwrap(), 10_000_000);
    }

    #[test]
    fn recovery_writes_single_node_rpm_and_does_not_lower_the_budget() {
        let store = MemoryStore::new();
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(60),
                tpm: None,
                day_micro_usd: Some(10_000_000),
                month_micro_usd: None,
                max_concurrent: None,
            }],
            true,
        );
        let mut engine = Engine::new(books, store.clone());
        let now = 1_700_000_000;
        let mut admitted = 0;
        while engine.books.admit(&charge(now)).is_ok() {
            admitted += 1;
        }
        assert_eq!(admitted, 60);
        let budget_key = format!("budget:day:{}:org:org", period_day(now));
        store
            .clone()
            .grant(&budget_key, 10_000_000, 5_000, 86_400)
            .unwrap();
        let stopped = store.get_shared(&budget_key);
        store.set_down(false);
        engine.books.set_degraded(false);
        engine.tick(now);
        let window = (now as u64) / 60;
        let rpm_key = format!("rl:rpm:{window}:org:org");
        assert_eq!(store.get_shared(&rpm_key), 60);
        assert!(store.get_shared(&budget_key) >= stopped);
    }

    struct SleepStore {
        calls: std::sync::Arc<std::sync::atomic::AtomicU64>,
    }

    impl Store for SleepStore {
        fn grant(&mut self, _: &str, _: u64, _: u64, _: u64) -> Result<u64, StoreDown> {
            self.calls
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            std::thread::sleep(std::time::Duration::from_millis(200));
            Ok(1)
        }
        fn add(&mut self, _: &str, _: i64, _: u64) -> Result<u64, StoreDown> {
            self.grant("", 0, 0, 0)
        }
        fn get(&mut self, _: &str) -> Result<u64, StoreDown> {
            self.grant("", 0, 0, 0)
        }
        fn exists(&mut self, _: &str) -> Result<bool, StoreDown> {
            Ok(false)
        }
        fn setnx(&mut self, _: &str, _: u64, _: u64) -> Result<bool, StoreDown> {
            Ok(true)
        }
    }

    #[test]
    fn admit_does_not_wait_on_a_blocked_store() {
        let books = Books::from_specs(
            1,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: Some(100),
                tpm: None,
                day_micro_usd: None,
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
        );
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let _engine = Engine::new(
            books.clone(),
            SleepStore {
                calls: calls.clone(),
            },
        );
        let started = std::time::Instant::now();
        assert!(books.admit(&charge(1_700_000_000)).is_err());
        assert!(started.elapsed() < std::time::Duration::from_millis(50));
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    #[test]
    fn redis_up_and_a_missing_budget_key_setnxs_the_rollup_sum() {
        let now = 1_700_000_000;
        let store = MemoryStore::new();
        let mut engine = Engine::new(budget_books(1), store.clone());
        engine.set_seed(|_| SeedRead::Sum(9_000_000));
        engine.tick(now);
        assert_eq!(engine.seed_calls(), 1);
        let key = format!("budget:day:{}:org:org", period_day(now));
        assert_eq!(store.get_shared(&key), 10_000_000);
        engine.tick(now);
        assert_eq!(engine.seed_calls(), 1);
    }

    #[test]
    fn redis_down_does_not_open_the_rollup_seed() {
        let now = 1_700_000_000;
        let store = MemoryStore::new();
        store.set_down(true);
        let mut engine = Engine::new(budget_books(1), store);
        engine.set_seed(|_| SeedRead::Sum(1));
        engine.tick(now);
        assert_eq!(engine.seed_calls(), 0);
    }

    #[test]
    fn an_unreadable_rollup_does_not_mint_a_budget() {
        let now = 1_700_000_000;
        let store = MemoryStore::new();
        let mut engine = Engine::new(budget_books(1), store.clone());
        engine.set_seed(|_| SeedRead::Unreadable);
        engine.tick(now);
        let key = format!("budget:day:{}:org:org", period_day(now));
        assert_eq!(store.get_shared(&key), 0);
        assert_eq!(engine.seed_calls(), 1);
    }

    fn budget_books(replicas: u64) -> Books {
        Books::from_specs(
            replicas,
            vec![ScopeSpec {
                kind: ScopeKind::Org,
                id: "org".into(),
                rpm: None,
                tpm: None,
                day_micro_usd: Some(10_000_000),
                month_micro_usd: None,
                max_concurrent: None,
            }],
            false,
        )
    }
}
