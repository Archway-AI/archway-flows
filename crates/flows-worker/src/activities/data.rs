use std::collections::BTreeSet;

use flows_data::{
    AggregateSpec, BlobStore, DataError, DedupeDecision, DedupeStore, SortKey, SplitOutSpec,
    TransformSpec, aggregate, compare_datasets, dedupe_items, hash_dedupe_key, hydrate_if_ref,
    limit_items, sort_items, split_out, transform,
};
use flows_kernel::{
    canonical::{CANONICAL_MAX_BYTES, CANONICAL_MAX_DEPTH, CanonicalError},
    expr::{eval_expr, parse_expr},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

use super::failure;

#[derive(Serialize, Deserialize)]
pub struct ExternalizeInput {
    pub org_id: String,
    pub value: Value,
    pub threshold_bytes: Option<usize>,
}

#[derive(Serialize, Deserialize)]
pub struct HydrateInput {
    pub org_id: String,
    pub value: Value,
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
}

pub(super) fn data_code(error: &DataError) -> &'static str {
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
        _ => "DATA_ERROR",
    }
}

pub(super) fn data_error(error: DataError) -> ActivityError {
    failure(data_code(&error), true)
}

// Expand in place, bounding both reference chains and repeated references to large blobs.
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
            // Only charge a length that hydrate_if_ref has verified.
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
        self,
        org_id: &str,
        blobs: &dyn BlobStore,
        dedupe: &dyn DedupeStore,
    ) -> Result<Value, DataError> {
        let load = |value| hydrate(blobs, org_id, value);
        match self {
            Self::Transform { input, ctx, spec } => {
                let input = load(input).await?;
                if spec == TransformSpec::default() {
                    // A legacy output template may yield a scalar or an array.
                    return Ok(input);
                }
                let ctx = load(ctx).await?;
                transform(&input, &ctx, &spec)
            }
            Self::SplitOut { input, spec } => {
                Ok(Value::Array(split_out(&load(input).await?, &spec)?))
            }
            Self::Aggregate { input, spec } => aggregate(&items(load(input).await?)?, &spec),
            Self::Sort { input, keys } => Ok(Value::Array(sort_items(
                &items(load(input).await?)?,
                &keys,
            )?)),
            Self::Limit {
                input,
                offset,
                limit,
            } => Ok(Value::Array(limit_items(
                &items(load(input).await?)?,
                offset,
                limit,
            )?)),
            Self::CompareDatasets { a, b, key_field } => {
                let left = items(load(a).await?)?;
                let right = items(load(b).await?)?;
                Ok(serde_json::to_value(compare_datasets(
                    &left, &right, &key_field,
                )?)?)
            }
            Self::Dedupe {
                input,
                key_expr,
                base_ctx,
                scope_key,
                ttl_sec,
            } => {
                let rows = items(load(input).await?)?;
                let base_ctx = match base_ctx {
                    Some(ctx) => Some(load(ctx).await?),
                    None => None,
                };
                let unique = dedupe_items(&rows, &key_expr, base_ctx.as_ref())?;
                let Some(scope) = scope_key else {
                    return Ok(Value::Array(unique));
                };

                // Re-evaluate keys at the original loop.index, before removing duplicates.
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
                            .check_and_mark(org_id, &scope, &hash, ttl_sec)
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
        }
    }
}
