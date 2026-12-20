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
}

#[derive(Default)]
pub struct InMemoryDedupeStore {
    entries: Mutex<ExpiringMap<()>>,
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
        let key = StateKey::new(org_id, scope_key, key_hash)?;
        let expiry = expires_at(now, ttl_sec)?;
        let mut entries = self.entries.lock().await;
        entries.expire(now);
        if entries.get(&key).is_some() {
            return Ok(DedupeDecision::Duplicate);
        }
        entries.insert(key, (), Some(expiry));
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
}
