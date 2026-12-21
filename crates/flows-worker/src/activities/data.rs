use std::collections::{BTreeMap, BTreeSet};

use flows_data::{
    AggregateSpec, BlobStore, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, DataError, DedupeDecision,
    DedupeStore, SortKey, SplitOutSpec, TransformSpec, aggregate, compare_datasets, dedupe_items,
    externalize_if_large, hash_dedupe_key, hydrate_if_ref, limit_items, sort_items, split_out,
    transform,
};
use flows_kernel::{
    canonical::{CANONICAL_MAX_BYTES, CANONICAL_MAX_DEPTH, CanonicalError},
    expr::{eval_expr, parse_expr},
    ir::ExprOrString,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

use super::failure;
use crate::workflow::join_by_key_values;

#[derive(Serialize, Deserialize)]
pub struct ExternalizeInput {
    pub org_id: String,
    pub value: Value,
    pub threshold_bytes: Option<usize>,
}

// The ordinary blob.externalize payload stays wire-compatible. Large batches
// must be joined inside the activity so their contents never return to history.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub enum ExternalizeRequest {
    Value(ExternalizeInput),
    ForEach { org_id: String, batches: Vec<Value> },
}

impl From<ExternalizeInput> for ExternalizeRequest {
    fn from(input: ExternalizeInput) -> Self {
        Self::Value(input)
    }
}

pub(crate) fn combine_batches(batches: Vec<Value>) -> Result<Value, DataError> {
    let batch_count = batches.len();
    let mut results = Vec::new();
    for batch in batches {
        results.extend(items(batch)?);
    }
    let mut output = json!({"count":results.len(),"batchCount":batch_count});
    output["results"] = Value::Array(results);
    Ok(output)
}

impl ExternalizeRequest {
    pub(crate) async fn execute(
        self,
        store: &dyn BlobStore,
        default: usize,
    ) -> Result<Value, DataError> {
        let input = match self {
            Self::Value(input) => input,
            Self::ForEach {
                org_id,
                mut batches,
            } => {
                for batch in &mut batches {
                    *batch = hydrate_if_ref(store, &org_id, batch.take()).await?;
                }
                ExternalizeInput {
                    org_id,
                    value: combine_batches(batches)?,
                    threshold_bytes: None,
                }
            }
        };
        let threshold = input
            .threshold_bytes
            .unwrap_or(default)
            .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES);
        externalize_if_large(store, &input.org_id, input.value, threshold).await
    }
}

#[derive(Serialize, Deserialize)]
pub struct HydrateInput {
    pub org_id: String,
    pub value: Value,
}

#[derive(Serialize, Deserialize)]
pub struct PartitionBlobInput {
    pub org_id: String,
    pub value: Value,
    pub batch_size: usize,
    pub max_items: usize,
}

#[derive(Serialize, Deserialize)]
pub struct PartitionBlobOutput {
    pub count: usize,
    pub batches: Vec<Value>,
}

impl PartitionBlobInput {
    pub(crate) async fn execute(
        self,
        store: &dyn BlobStore,
        threshold: usize,
    ) -> Result<PartitionBlobOutput, DataError> {
        if self.batch_size == 0 || self.max_items == 0 {
            return Err(DataError::InvalidKey);
        }
        let hydrated = hydrate_if_ref(store, &self.org_id, self.value).await?;
        let rows = items(hydrated)?;
        if rows.len() > self.max_items {
            return Err(DataError::ItemLimitExceeded);
        }
        let count = rows.len();
        let mut inline_budget = threshold.min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES);
        let mut batches = Vec::with_capacity(count.div_ceil(self.batch_size));
        for chunk in rows.chunks(self.batch_size) {
            let chunk_val = Value::Array(chunk.to_vec());
            let stored = match flows_data::bounded_json_size(&chunk_val, inline_budget)? {
                Some(bytes) => {
                    inline_budget = inline_budget.saturating_sub(bytes);
                    chunk_val
                }
                None => externalize_if_large(store, &self.org_id, chunk_val, 0).await?,
            };
            batches.push(stored);
        }
        let output = PartitionBlobOutput { count, batches };
        if flows_data::bounded_json_size(&output, 512 * 1024)?.is_none() {
            return Err(DataError::ByteLimitExceeded);
        }
        Ok(output)
    }
}

#[derive(Serialize, Deserialize)]
pub struct ShapeInput {
    pub org_id: String,
    pub operation: ShapeOperation,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShapeOperation {
    Transform {
        input: Value,
        ctx: Value,
        spec: TransformSpec,
    },
    SplitOut {
        input: Value,
        spec: SplitOutSpec,
    },
    Aggregate {
        input: Value,
        spec: AggregateSpec,
    },
    Sort {
        input: Value,
        keys: Vec<SortKey>,
    },
    Limit {
        input: Value,
        offset: usize,
        limit: Option<usize>,
    },
    Dedupe {
        input: Value,
        key_expr: String,
        base_ctx: Option<Value>,
        scope_key: Option<String>,
        ttl_sec: u64,
    },
    CompareDatasets {
        a: Value,
        b: Value,
        key_field: String,
    },
    JoinByKey {
        key: ExprOrString,
        reached: BTreeMap<String, Value>,
        data: Value,
    },
}

pub(crate) fn data_code(error: &DataError) -> &'static str {
    match error {
        DataError::BlobNotFound => "BLOB_NOT_FOUND",
        DataError::CrossOrgAccess => "CROSS_ORG_ACCESS",
        DataError::IntegrityMismatch => "INTEGRITY_MISMATCH",
        DataError::InvalidBlobRef => "INVALID_BLOB_REF",
        DataError::ItemLimitExceeded => "ITEM_LIMIT_EXCEEDED",
        DataError::ByteLimitExceeded | DataError::Canonical(CanonicalError::Bytes) => {
            "BYTE_LIMIT_EXCEEDED"
        }
        DataError::MissingPath => "MISSING_PATH",
        DataError::DuplicateKey => "DUPLICATE_KEY",
        DataError::BackendUnavailable => "DEDUPE_BACKEND_UNAVAILABLE",
        _ => "DATA_ERROR",
    }
}

pub(super) fn data_error(error: DataError) -> ActivityError {
    let retryable = matches!(error, DataError::BackendUnavailable);
    failure(data_code(&error), !retryable)
}

pub(super) async fn hydrate(
    store: &dyn BlobStore,
    org_id: &str,
    mut value: Value,
) -> Result<Value, DataError> {
    let mut remaining = CANONICAL_MAX_BYTES;
    let mut stack = vec![(&mut value, 0)];
    while let Some((node, depth)) = stack.pop() {
        if depth > CANONICAL_MAX_DEPTH {
            return Err(DataError::DepthLimitExceeded);
        }
        if let Some(reference) = node.get("$blobRef") {
            let bytes = reference.get("bytes").and_then(Value::as_u64);
            *node = hydrate_if_ref(store, org_id, node.take()).await?;
            let bytes = bytes.ok_or(DataError::InvalidBlobRef)?;
            remaining = remaining
                .checked_sub(bytes as usize)
                .ok_or(DataError::ByteLimitExceeded)?;
            stack.push((node, depth + 1));
            continue;
        }
        match node {
            Value::Object(fields) => stack.extend(fields.values_mut().map(|v| (v, depth + 1))),
            Value::Array(items) => stack.extend(items.iter_mut().map(|v| (v, depth + 1))),
            _ => {}
        }
    }
    Ok(value)
}

fn items(input: Value) -> Result<Vec<Value>, DataError> {
    match input {
        Value::Array(values) => Ok(values),
        _ => Err(DataError::NotAnArray),
    }
}

impl ShapeOperation {
    pub(super) async fn execute(
        mut self,
        org_id: &str,
        blobs: &dyn BlobStore,
        dedupe: &dyn DedupeStore,
        owner_id: &str,
    ) -> Result<Value, DataError> {
        let load = |value| hydrate(blobs, org_id, value);
        match &mut self {
            Self::Transform { input, ctx, spec } => {
                *input = load(input.take()).await?;
                if *spec != TransformSpec::default() {
                    *ctx = load(ctx.take()).await?;
                }
            }
            Self::SplitOut { input, .. }
            | Self::Aggregate { input, .. }
            | Self::Sort { input, .. }
            | Self::Limit { input, .. } => {
                *input = load(input.take()).await?;
            }
            Self::CompareDatasets { a, b, .. } => {
                *a = load(a.take()).await?;
                *b = load(b.take()).await?;
            }
            Self::Dedupe {
                input, base_ctx, ..
            } => {
                *input = load(input.take()).await?;
                if let Some(ctx) = base_ctx {
                    *ctx = load(ctx.take()).await?;
                }
            }
            Self::JoinByKey { reached, data, .. } => {
                for value in reached.values_mut() {
                    *value = load(value.take()).await?;
                }
                *data = load(data.take()).await?;
            }
        }
        let Self::Dedupe {
            input,
            key_expr,
            base_ctx,
            scope_key: Some(scope),
            ttl_sec,
        } = self
        else {
            return self.compute();
        };
        let rows = items(input)?;
        let unique = dedupe_items(&rows, &key_expr, base_ctx.as_ref())?;
        let expr = parse_expr(&key_expr)?;
        let mut ctx = base_ctx.unwrap_or_else(|| json!({}));
        let mut seen = BTreeSet::new();
        let mut output = Vec::with_capacity(unique.len());
        for (index, row) in rows.into_iter().enumerate() {
            ctx["loop"] = json!({ "index": index });
            ctx["loop"]["item"] = row;
            let hash = hash_dedupe_key(&eval_expr(&expr, &ctx)?)?;
            if seen.insert(hash.clone())
                && dedupe
                    .check_and_mark_owned(org_id, &scope, &hash, ttl_sec, owner_id)
                    .await?
                    == DedupeDecision::Unique
            {
                output.push(ctx["loop"]["item"].take());
            }
            if seen.len() == unique.len() {
                break;
            }
        }
        Ok(Value::Array(output))
    }

    pub(crate) fn compute(self) -> Result<Value, DataError> {
        match self {
            Self::Transform { input, ctx, spec } => {
                if spec == TransformSpec::default() {
                    return Ok(input);
                }
                transform(&input, &ctx, &spec)
            }
            Self::SplitOut { input, spec } => Ok(Value::Array(split_out(&input, &spec)?)),
            Self::Aggregate { input, spec } => aggregate(&items(input)?, &spec),
            Self::Sort { input, keys } => Ok(Value::Array(sort_items(&items(input)?, &keys)?)),
            Self::Limit {
                input,
                offset,
                limit,
            } => Ok(Value::Array(limit_items(&items(input)?, offset, limit)?)),
            Self::CompareDatasets { a, b, key_field } => Ok(serde_json::to_value(
                compare_datasets(&items(a)?, &items(b)?, &key_field)?,
            )?),
            Self::JoinByKey { key, reached, data } => {
                join_by_key_values(&key, &reached, &data).map_err(|_| DataError::InvalidKey)
            }
            Self::Dedupe {
                input,
                key_expr,
                base_ctx,
                scope_key: None,
                ..
            } => Ok(Value::Array(dedupe_items(
                &items(input)?,
                &key_expr,
                base_ctx.as_ref(),
            )?)),
            Self::Dedupe {
                scope_key: Some(_), ..
            } => Err(DataError::InvalidKey),
        }
    }
}
