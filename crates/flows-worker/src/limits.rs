use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub const DEFAULT_MAX_PER_ORG: usize = 8;
pub const DEFAULT_MAX_GLOBAL: usize = 64;
pub const DEFAULT_MAX_ORGS: usize = 4096;
pub const DEFAULT_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_MAX_BUCKETS: usize = 4096;
pub const DEFAULT_MAX_BUCKETS_PER_ORG: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TenantLimitError {
    #[error("TENANT_CONCURRENCY_LIMITED")]
    ConcurrencyLimited,
}

impl TenantLimitError {
    pub fn code(self) -> &'static str {
        "TENANT_CONCURRENCY_LIMITED"
    }
}

#[derive(Clone)]
pub struct TenantConcurrencyLimiter {
    global: Arc<Semaphore>,
    orgs: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    max_per_org: usize,
    max_orgs: usize,
}

#[derive(Debug)]
pub struct TenantConcurrencyPermit {
    _org: OwnedSemaphorePermit,
    _global: OwnedSemaphorePermit,
}

impl Default for TenantConcurrencyLimiter {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_PER_ORG, DEFAULT_MAX_GLOBAL)
    }
}

impl TenantConcurrencyLimiter {
    pub fn new(max_per_org: usize, max_global: usize) -> Self {
        Self::with_max_orgs(max_per_org, max_global, DEFAULT_MAX_ORGS)
    }

    pub fn with_max_orgs(max_per_org: usize, max_global: usize, max_orgs: usize) -> Self {
        Self {
            global: Arc::new(Semaphore::new(max_global.min(Semaphore::MAX_PERMITS))),
            orgs: Default::default(),
            max_per_org: max_per_org.min(Semaphore::MAX_PERMITS),
            max_orgs,
        }
    }

    fn org(&self, id: &str) -> Result<Arc<Semaphore>, TenantLimitError> {
        let mut orgs = self
            .orgs
            .lock()
            .map_err(|_| TenantLimitError::ConcurrencyLimited)?;
        if let Some(sem) = orgs.get(id) {
            return Ok(sem.clone());
        }
        if orgs.len() >= self.max_orgs {
            orgs.retain(|_, sem| {
                Arc::strong_count(sem) != 1 || sem.available_permits() != self.max_per_org
            });
            if orgs.len() >= self.max_orgs {
                return Err(TenantLimitError::ConcurrencyLimited);
            }
        }
        let sem = Arc::new(Semaphore::new(self.max_per_org));
        orgs.insert(id.to_owned(), sem.clone());
        Ok(sem)
    }

    pub async fn try_acquire_or_wait(
        &self,
        org_id: &str,
        timeout: Duration,
    ) -> Result<TenantConcurrencyPermit, TenantLimitError> {
        // Waiting behind one's own tenant must never reserve a global slot.
        tokio::time::timeout(timeout, async {
            let org = self
                .org(org_id)?
                .acquire_owned()
                .await
                .map_err(|_| TenantLimitError::ConcurrencyLimited)?;
            let global = self
                .global
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| TenantLimitError::ConcurrencyLimited)?;
            Ok(TenantConcurrencyPermit {
                _org: org,
                _global: global,
            })
        })
        .await
        .map_err(|_| TenantLimitError::ConcurrencyLimited)?
    }
}

struct Bucket {
    tokens: f64,
    last_refill: Instant,
}

impl Bucket {
    fn available(&self, now: Instant, rate: f64) -> f64 {
        self.tokens
            + now
                .saturating_duration_since(self.last_refill)
                .as_secs_f64()
                * rate
    }
}

type Buckets = HashMap<(String, String), Bucket>;

#[derive(Clone)]
pub struct ConnectorRateLimiter {
    buckets: Arc<Mutex<Buckets>>,
    capacity: f64,
    refill_per_sec: f64,
    max_buckets: usize,
}

impl Default for ConnectorRateLimiter {
    fn default() -> Self {
        Self::new(1000.0, 1000.0)
    }
}

impl ConnectorRateLimiter {
    pub fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self::with_max_buckets(capacity, refill_per_sec, DEFAULT_MAX_BUCKETS)
    }

    pub fn with_max_buckets(capacity: f64, refill_per_sec: f64, max_buckets: usize) -> Self {
        Self {
            buckets: Default::default(),
            capacity,
            refill_per_sec,
            max_buckets: max_buckets.min(DEFAULT_MAX_BUCKETS),
        }
    }

    fn retry_after(&self, missing_tokens: f64) -> Duration {
        let seconds = (missing_tokens / self.refill_per_sec).max(0.001);
        Duration::try_from_secs_f64(seconds).unwrap_or(DEFAULT_ACQUIRE_TIMEOUT)
    }

    fn make_room(&self, buckets: &mut Buckets, org_id: &str, now: Instant) -> Result<(), Duration> {
        let org_full = buckets.len() >= DEFAULT_MAX_BUCKETS_PER_ORG
            && buckets.keys().filter(|(org, _)| org == org_id).count()
                >= DEFAULT_MAX_BUCKETS_PER_ORG;
        if !org_full && buckets.len() < self.max_buckets {
            return Ok(());
        }

        // At the org cap only a full bucket belonging to that org can free a slot.
        let mut most_tokens = 0.0_f64;
        buckets.retain(|(org, _), bucket| {
            if org_full && org != org_id {
                return true;
            }
            let tokens = bucket.available(now, self.refill_per_sec);
            most_tokens = most_tokens.max(tokens);
            tokens < self.capacity
        });
        if most_tokens < self.capacity {
            return Err(self.retry_after(self.capacity - most_tokens));
        }
        Ok(())
    }

    pub fn check(&self, org_id: &str, connector_key: &str) -> Result<(), Duration> {
        self.check_at(org_id, connector_key, Instant::now())
    }

    pub fn check_at(
        &self,
        org_id: &str,
        connector_key: &str,
        now: Instant,
    ) -> Result<(), Duration> {
        if self.max_buckets == 0
            || self.capacity < 1.0
            || !self.capacity.is_finite()
            || self.refill_per_sec <= 0.0
            || !self.refill_per_sec.is_finite()
        {
            return Err(DEFAULT_ACQUIRE_TIMEOUT);
        }
        let mut buckets = self.buckets.lock().map_err(|_| DEFAULT_ACQUIRE_TIMEOUT)?;
        let key = (org_id.to_owned(), connector_key.to_owned());
        if !buckets.contains_key(&key) {
            self.make_room(&mut buckets, org_id, now)?;
        }
        let bucket = buckets.entry(key).or_insert(Bucket {
            tokens: self.capacity,
            last_refill: now,
        });
        bucket.tokens = bucket
            .available(now, self.refill_per_sec)
            .min(self.capacity);
        bucket.last_refill = now.max(bucket.last_refill);
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            Ok(())
        } else {
            Err(self.retry_after(1.0 - bucket.tokens))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn noisy_waiters_do_not_reserve_global_permits() {
        let limiter = TenantConcurrencyLimiter::new(1, 2);
        let clone = limiter.clone();
        let active = limiter
            .try_acquire_or_wait("noisy", Duration::ZERO)
            .await
            .unwrap();
        let mut waiting = Box::pin(clone.try_acquire_or_wait("noisy", DEFAULT_ACQUIRE_TIMEOUT));
        assert!(futures::poll!(&mut waiting).is_pending());
        let quiet = limiter
            .try_acquire_or_wait("quiet", Duration::ZERO)
            .await
            .unwrap();
        let err = limiter
            .try_acquire_or_wait("third", Duration::ZERO)
            .await
            .unwrap_err();
        assert_eq!(err.code(), "TENANT_CONCURRENCY_LIMITED");
        drop(active);
        let next = waiting.await.unwrap();
        drop(quiet);
        // The timed-out global acquisition must have released its org slot.
        let _third = clone
            .try_acquire_or_wait("third", Duration::ZERO)
            .await
            .unwrap();
        drop(next);
    }

    #[tokio::test]
    async fn evicts_only_idle_tenants_and_releases_cancelled_waiters() {
        let limiter = TenantConcurrencyLimiter::with_max_orgs(1, 1, 2);
        let active = limiter
            .try_acquire_or_wait("a", Duration::ZERO)
            .await
            .unwrap();
        let mut waiting = Box::pin(limiter.try_acquire_or_wait("b", DEFAULT_ACQUIRE_TIMEOUT));
        assert!(futures::poll!(&mut waiting).is_pending());
        assert_eq!(
            limiter
                .try_acquire_or_wait("c", Duration::ZERO)
                .await
                .unwrap_err(),
            TenantLimitError::ConcurrencyLimited
        );
        drop(waiting);
        drop(active);
        let _c = limiter
            .try_acquire_or_wait("c", Duration::ZERO)
            .await
            .unwrap();
        assert!(
            limiter
                .try_acquire_or_wait("c", Duration::from_millis(1))
                .await
                .is_err()
        );
    }

    #[test]
    fn fractional_refills_are_capped_and_shared_across_clones() {
        let rate = ConnectorRateLimiter::new(2.0, 5.0);
        let t = Instant::now();
        let check = |ms| {
            rate.clone()
                .check_at("a", "connect:shop", t + Duration::from_millis(ms))
        };
        assert_eq!(check(0), Ok(()));
        assert_eq!(check(0), Ok(()));
        assert_eq!(check(0), Err(Duration::from_millis(200)));
        assert_eq!(check(50), Err(Duration::from_millis(150)));
        assert_eq!(check(0), Err(Duration::from_millis(150)));
        assert_eq!(rate.check_at("b", "connect:shop", t), Ok(()));
        assert_eq!(rate.check_at("a", "agent:shop", t), Ok(()));
        assert_eq!(check(200), Ok(()));
        assert_eq!(check(2000), Ok(()));
        assert_eq!(check(2000), Ok(()));
        assert_eq!(check(2000), Err(Duration::from_millis(200)));
    }

    #[test]
    fn global_cap_waits_for_full_refill_and_preserves_drained_buckets() {
        let rate = ConnectorRateLimiter::with_max_buckets(1.0, 1.0, 2);
        let t = Instant::now();
        let check = |org, ms| rate.check_at(org, "api", t + Duration::from_millis(ms));
        check("a", 0).unwrap();
        check("b", 500).unwrap();
        assert_eq!(check("c", 750), Err(Duration::from_millis(250)));
        assert_eq!(check("a", 750), Err(Duration::from_millis(250)));
        check("c", 1000).unwrap();
        assert_eq!(check("b", 1100), Err(Duration::from_millis(400)));
        assert_eq!(check("d", 1200), Err(Duration::from_millis(300)));
        check("d", 1500).unwrap();
        assert_eq!(check("c", 1500), Err(Duration::from_millis(500)));
    }

    #[test]
    fn org_cap_cannot_be_bypassed_by_cycling_keys_or_evicting_another_org() {
        let rate = ConnectorRateLimiter::with_max_buckets(2.0, 1.0, 257);
        let t = Instant::now();
        let check = |org, key: &str, ms| rate.check_at(org, key, t + Duration::from_millis(ms));
        for id in 0..256 {
            check("noisy", &id.to_string(), 0).unwrap();
        }
        check("noisy", "0", 0).unwrap();
        assert_eq!(check("noisy", "new", 0), Err(Duration::from_secs(1)));
        check("quiet", "api", 0).unwrap();
        assert_eq!(check("noisy", "0", 0), Err(Duration::from_secs(1)));
        for id in 1..256 {
            check("noisy", &id.to_string(), 0).unwrap();
        }
        // The quiet org's bucket is full, but all noisy buckets are only half full.
        assert_eq!(check("noisy", "new", 1000), Err(Duration::from_secs(1)));
        check("quiet", "new", 1000).unwrap();
        check("noisy", "new", 2000).unwrap();
    }

    #[test]
    fn high_rates_have_a_minimum_delay_and_invalid_limits_fail_closed() {
        let t = Instant::now();
        let rate = ConnectorRateLimiter::new(1.0, 10_000.0);
        rate.check_at("a", "api", t).unwrap();
        assert_eq!(rate.check_at("a", "api", t), Err(Duration::from_millis(1)));
        for rate in [
            ConnectorRateLimiter::new(1.0, 0.0),
            ConnectorRateLimiter::new(f64::NAN, 1.0),
            ConnectorRateLimiter::with_max_buckets(1.0, 1.0, 0),
        ] {
            assert!(rate.check("a", "api").is_err());
        }
    }
}
