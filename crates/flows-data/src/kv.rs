use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    time::{SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::{DataError, validate_org_id};

#[async_trait]
pub trait FlowStateKv: Send + Sync {
    async fn get(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
    ) -> Result<Option<Value>, DataError>;

    async fn set(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
        value: Value,
        ttl_sec: Option<u64>,
    ) -> Result<(), DataError>;

    async fn delete(&self, org_id: &str, namespace: &str, key: &str) -> Result<bool, DataError>;
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct StateKey(String, String, String);

impl StateKey {
    pub(crate) fn new(org_id: &str, namespace: &str, key: &str) -> Result<Self, DataError> {
        validate_org_id(org_id)?;
        if [namespace, key]
            .iter()
            .any(|s| s.trim().is_empty() || s.contains(char::is_control))
        {
            return Err(DataError::InvalidKey);
        }
        Ok(Self(org_id.into(), namespace.into(), key.into()))
    }
}

pub(crate) fn now_sec() -> Result<u64, DataError> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs())
}

pub(crate) fn expires_at(now: u64, ttl_sec: u64) -> Result<u64, DataError> {
    if ttl_sec == 0 {
        return Err(DataError::InvalidTtl);
    }
    now.checked_add(ttl_sec).ok_or(DataError::InvalidTtl)
}

#[derive(Default)]
pub(crate) struct ExpiringMap<T> {
    values: BTreeMap<StateKey, (T, Option<u64>)>,
    expirations: BTreeSet<(u64, StateKey)>,
}

impl<T> ExpiringMap<T> {
    pub(crate) fn expire(&mut self, now: u64) {
        while let Some((_, key)) = self.expirations.first().filter(|(at, _)| *at <= now) {
            self.values.remove(key);
            self.expirations.pop_first();
        }
    }

    pub(crate) fn get(&self, key: &StateKey) -> Option<&T> {
        self.values.get(key).map(|(value, _)| value)
    }

    fn remove(&mut self, key: &StateKey) -> bool {
        let Some((_, expiry)) = self.values.remove(key) else {
            return false;
        };
        if let Some(at) = expiry {
            self.expirations.remove(&(at, key.clone()));
        }
        true
    }

    pub(crate) fn insert(&mut self, key: StateKey, value: T, expiry: Option<u64>) {
        self.remove(&key);
        if let Some(at) = expiry {
            self.expirations.insert((at, key.clone()));
        }
        self.values.insert(key, (value, expiry));
    }
}

#[derive(Default)]
pub struct InMemoryFlowStateKv {
    entries: Mutex<ExpiringMap<Value>>,
}

impl InMemoryFlowStateKv {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get_at(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
        now: u64,
    ) -> Result<Option<Value>, DataError> {
        let key = StateKey::new(org_id, namespace, key)?;
        let mut entries = self.entries.lock().await;
        entries.expire(now);
        Ok(entries.get(&key).cloned())
    }

    pub async fn set_at(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
        value: Value,
        ttl_sec: Option<u64>,
        now: u64,
    ) -> Result<(), DataError> {
        let key = StateKey::new(org_id, namespace, key)?;
        let expiry = ttl_sec.map(|ttl| expires_at(now, ttl)).transpose()?;
        let mut entries = self.entries.lock().await;
        entries.expire(now);
        entries.insert(key, value, expiry);
        Ok(())
    }

    pub async fn delete_at(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
        now: u64,
    ) -> Result<bool, DataError> {
        let key = StateKey::new(org_id, namespace, key)?;
        let mut entries = self.entries.lock().await;
        entries.expire(now);
        Ok(entries.remove(&key))
    }
}

#[async_trait]
impl FlowStateKv for InMemoryFlowStateKv {
    async fn get(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
    ) -> Result<Option<Value>, DataError> {
        self.get_at(org_id, namespace, key, now_sec()?).await
    }

    async fn set(
        &self,
        org_id: &str,
        namespace: &str,
        key: &str,
        value: Value,
        ttl_sec: Option<u64>,
    ) -> Result<(), DataError> {
        self.set_at(org_id, namespace, key, value, ttl_sec, now_sec()?)
            .await
    }

    async fn delete(&self, org_id: &str, namespace: &str, key: &str) -> Result<bool, DataError> {
        self.delete_at(org_id, namespace, key, now_sec()?).await
    }
}
