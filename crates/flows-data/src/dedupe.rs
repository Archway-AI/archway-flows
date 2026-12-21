use std::collections::BTreeSet;

use async_trait::async_trait;
use flows_kernel::{
    canonical::{canonical_digest, canonicalize_json},
    expr::{eval_expr, parse_expr},
};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::{
    DataError,
    error::validate_item_count,
    kv::{ExpiringMap, StateKey, expires_at, now_sec},
};

pub fn dedupe_items(
    items: &[Value],
    key_expr: &str,
    base_ctx: Option<&Value>,
) -> Result<Vec<Value>, DataError> {
    validate_item_count(items)?;
    let expr = parse_expr(key_expr)?;
    let mut ctx = match base_ctx {
        Some(ctx @ Value::Object(_)) => ctx.clone(),
        Some(_) => return Err(DataError::NotAnObject),
        None => json!({}),
    };
    let mut seen = BTreeSet::new();
    let mut output = Vec::new();
    for (index, item) in items.iter().enumerate() {
        ctx["loop"] = json!({ "item": item, "index": index });
        let key = eval_expr(&expr, &ctx)?;
        if seen.insert(canonicalize_json(&key)?) {
            output.push(item.clone());
        }
    }
    Ok(output)
}

pub fn hash_dedupe_key(value: &Value) -> Result<String, DataError> {
    Ok(canonical_digest("flows-dedupe/v1", value)?)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DedupeDecision {
    Unique,
    Duplicate,
}

#[async_trait]
pub trait DedupeStore: Send + Sync {
    async fn check_and_mark(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
    ) -> Result<DedupeDecision, DataError>;

    async fn check_and_mark_owned(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        _owner_id: &str,
    ) -> Result<DedupeDecision, DataError> {
        self.check_and_mark(org_id, scope_key, key_hash, ttl_sec)
            .await
    }
}

#[derive(Default)]
pub struct InMemoryDedupeStore {
    entries: Mutex<ExpiringMap<Option<String>>>,
}

impl InMemoryDedupeStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn check_and_mark_at(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        now: u64,
    ) -> Result<DedupeDecision, DataError> {
        self.check_and_mark_owned_at(org_id, scope_key, key_hash, ttl_sec, None, now)
            .await
    }

    pub async fn check_and_mark_owned_at(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        owner_id: Option<&str>,
        now: u64,
    ) -> Result<DedupeDecision, DataError> {
        let key = StateKey::new(org_id, scope_key, key_hash)?;
        let expiry = expires_at(now, ttl_sec)?;
        let mut entries = self.entries.lock().await;
        entries.expire(now);
        if let Some(existing_owner) = entries.get(&key) {
            if let (Some(existing), Some(owner)) = (existing_owner.as_deref(), owner_id)
                && existing == owner
            {
                entries.insert(key, Some(owner.to_owned()), Some(expiry));
                return Ok(DedupeDecision::Unique);
            }
            return Ok(DedupeDecision::Duplicate);
        }
        entries.insert(key, owner_id.map(str::to_owned), Some(expiry));
        Ok(DedupeDecision::Unique)
    }
}

#[async_trait]
impl DedupeStore for InMemoryDedupeStore {
    async fn check_and_mark(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
    ) -> Result<DedupeDecision, DataError> {
        self.check_and_mark_at(org_id, scope_key, key_hash, ttl_sec, now_sec()?)
            .await
    }

    async fn check_and_mark_owned(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        owner_id: &str,
    ) -> Result<DedupeDecision, DataError> {
        self.check_and_mark_owned_at(
            org_id,
            scope_key,
            key_hash,
            ttl_sec,
            Some(owner_id),
            now_sec()?,
        )
        .await
    }
}
