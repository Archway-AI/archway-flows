use super::{Execution, Output, State, Step, StepResult, template};
use crate::activities::{ExternalizeInput, FlowActivities, ShapeInput, ShapeOperation};
use flows_data::{DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, TransformSpec};
use flows_kernel::{
    expr::{expr_uses_trigger, extract_step_refs, parse_expr},
    ir::{Config, NodeKind, NodeSpec},
    validate::dedupe_field_expr,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use temporalio_sdk::LocalActivityOptions;

const INVALID: &str = "DATA_ERROR";
const DATA_SHAPING_V2_PATCH: &str = "flows-data-shaping-v2";
const TRANSFORM_FIELDS: &[&str] = &["fields", "pick", "omit", "merge", "rename"];

pub(super) fn json_size(value: &impl Serialize, limit: usize) -> StepResult<Option<usize>> {
    flows_data::bounded_json_size(value, limit).map_err(|_| INVALID)
}

fn inline(operation: &ShapeOperation) -> StepResult<bool> {
    let (first, second) = match operation {
        ShapeOperation::Transform { input, ctx, spec } => {
            if spec.fields.contains_key("$blobRef")
                || spec.fields.values().chain(&spec.merge).any(contains_blob)
            {
                return Ok(false);
            }
            (input, Some(ctx))
        }
        ShapeOperation::SplitOut { input, .. }
        | ShapeOperation::Aggregate { input, .. }
        | ShapeOperation::Sort { input, .. }
        | ShapeOperation::Limit { input, .. } => (input, None),
        ShapeOperation::CompareDatasets { a, b, .. } => (a, Some(b)),
        ShapeOperation::JoinByKey { .. } => return Ok(false),
        ShapeOperation::Dedupe {
            scope_key: Some(_), ..
        } => return Ok(false),
        ShapeOperation::Dedupe {
            input, base_ctx, ..
        } => (input, base_ctx.as_ref()),
    };
    let mut remaining = DEFAULT_EXTERNALIZE_THRESHOLD_BYTES;
    for value in [Some(first), second].into_iter().flatten() {
        let Some(bytes) = json_size(value, remaining)? else {
            return Ok(false);
        };
        if contains_blob(value) {
            return Ok(false);
        }
        remaining -= bytes;
    }
    Ok(true)
}

fn field<'a>(config: &'a Config, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| config.get(*name))
}

fn select(config: &Config, names: &[&str]) -> Value {
    Value::Object(
        names
            .iter()
            .filter_map(|&k| config.get(k).map(|v| (k.to_owned(), v.clone())))
            .collect(),
    )
}

fn parse<T: DeserializeOwned>(value: Value) -> StepResult<T> {
    serde_json::from_value(value).map_err(|_| INVALID)
}

fn contains_blob(value: &Value) -> bool {
    match value {
        Value::Object(fields) => {
            fields.contains_key("$blobRef") || fields.values().any(contains_blob)
        }
        Value::Array(items) => items.iter().any(contains_blob),
        _ => false,
    }
}

fn context(template: &Value, data: &Value) -> StepResult<Value> {
    let mut ctx = json!({"steps":{}, "vars":data["vars"]});
    let mut pending = vec![template];
    while let Some(value) = pending.pop() {
        match value {
            Value::Object(fields) => {
                if let Some(source) = fields.get("$expr").and_then(Value::as_str) {
                    let expr = parse_expr(source).map_err(|_| "INVALID_EXPRESSION")?;
                    if expr_uses_trigger(&expr) {
                        ctx["trigger"] = data["trigger"].clone();
                    }
                    for id in extract_step_refs(&expr) {
                        if let Some(step) = data["steps"].get(&id) {
                            ctx["steps"][id] = step.clone();
                        }
                    }
                } else {
                    pending.extend(fields.values());
                }
            }
            Value::Array(items) => pending.extend(items),
            _ => {}
        }
    }
    Ok(ctx)
}

fn operation(kind: &NodeKind, data: &Value, v2: bool) -> StepResult<ShapeOperation> {
    let input =
        |config: &Config, aliases: &[&str]| template(field(config, aliases).ok_or(INVALID)?, data);
    let items = |config| input(config, &["input", "items"]);
    Ok(match kind {
        NodeKind::SplitOut(config) => ShapeOperation::SplitOut {
            input: input(config, &["input", "source"])?,
            spec: parse(select(
                config,
                if v2 {
                    &[
                        "path",
                        "includeParentFields",
                        "maxItems",
                        "ignoreMissing",
                        "parentPrefix",
                    ]
                } else {
                    &["path", "includeParentFields", "maxItems"]
                },
            ))?,
        },
        NodeKind::Aggregate(config) => {
            ShapeOperation::Aggregate {
                input: items(config)?,
                spec: parse(config.get("spec").cloned().unwrap_or_else(|| {
                    select(config, &["op", "field", "skipNulls", "aggregations"])
                }))?,
            }
        }
        NodeKind::Sort(config) => ShapeOperation::Sort {
            input: items(config)?,
            keys: match config.get("keys") {
                Some(keys) => parse(keys.clone())?,
                None => vec![parse(select(config, &["field", "direction"]))?],
            },
        },
        NodeKind::Limit(config) => {
            let number = |value| parse::<usize>(template(value, data)?);
            ShapeOperation::Limit {
                input: items(config)?,
                offset: config.get("offset").map(number).transpose()?.unwrap_or(0),
                limit: field(config, &["limit", "count", "maxItems"])
                    .map(number)
                    .transpose()?,
            }
        }
        NodeKind::Dedupe(config) => {
            let field_expr = config
                .get("field")
                .map(dedupe_field_expr)
                .transpose()
                .map_err(|_| INVALID)?;
            let key_expr = match field(config, &["keyExpr", "key"]) {
                Some(Value::String(source)) => source.clone(),
                Some(value) => value
                    .get("$expr")
                    .and_then(Value::as_str)
                    .ok_or(INVALID)?
                    .to_owned(),
                None => field_expr.ok_or(INVALID)?,
            };
            let ctx = context(&json!({"$expr":key_expr}), data)?;
            let scope_key = field(config, &["scopeKey", "scope"])
                .map(|v| parse::<String>(template(v, data)?))
                .transpose()?;
            ShapeOperation::Dedupe {
                input: items(config)?,
                base_ctx: (ctx.get("trigger").is_some()
                    || ctx["steps"] != json!({})
                    || ctx["vars"] != json!({}))
                .then_some(ctx),
                key_expr,
                scope_key,
                ttl_sec: config
                    .get("ttlSec")
                    .map(|v| parse(template(v, data)?))
                    .transpose()?
                    .unwrap_or(86400),
            }
        }
        NodeKind::CompareDatasets(config) => ShapeOperation::CompareDatasets {
            a: input(config, &["a", "left", "datasetA"])?,
            b: input(config, &["b", "right", "datasetB"])?,
            key_field: parse(input(config, &["keyField", "key"])?)?,
        },
        _ => return Err("UNSUPPORTED_NODE"),
    })
}

fn shape_input_summary(request: &ShapeInput) -> StepResult<Value> {
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, request).map_err(|_| INVALID)?;
    Ok(json!({"requestSha256":hex::encode(digest.finalize())}))
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn externalize_output(
        &self,
        value: Value,
        step: &mut Step<'_>,
    ) -> StepResult<Value> {
        if self.ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) {
            flows_kernel::validate::secrets::inspect(&value)
                .map_err(|_| "RAW_SECRET_IN_RESPONSE")?;
        }
        if json_size(&value, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)?.is_some() {
            return Ok(value);
        }
        let request = ExternalizeInput {
            org_id: self.run.org_id.clone(),
            value,
            threshold_bytes: Some(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
        };
        if self.ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) {
            let options = LocalActivityOptions::builder()
                .schedule_to_close_timeout(self.run.timeout())
                .include_arguments_in_marker(false)
                .cancellation_token(step.cancel.clone())
                .build();
            return self
                .ctx
                .execute_local_activity(FlowActivities::externalize_blob, request, options)
                .await
                .map_err(|e| step.local_activity_error(self.ctx, e));
        }
        let mut options = self.run.options(None);
        options.cancellation_token = Some(step.cancel.clone());
        self.ctx
            .execute_activity(FlowActivities::externalize_blob, request, options)
            .await
            .map_err(|e| step.activity_error(self.ctx, e))
    }

    pub(super) async fn shape(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let org_id = self.run.org_id.clone();
        let operation = if let NodeKind::Transform { output, extra } = &node.kind {
            let input = output
                .as_ref()
                .or_else(|| extra.get("input"))
                .map(|v| template(v, data))
                .transpose()?
                .unwrap_or_else(|| json!({}));
            let spec = select(extra, TRANSFORM_FIELDS);
            if spec == json!({}) && !contains_blob(&input) {
                return self.externalize_output(input, step).await.map(Output::out);
            }
            let mut ctx = context(&spec, data)?;
            if let Some(binding) = data.get("loop") {
                ctx["loop"] = binding.clone();
            }
            ShapeOperation::Transform {
                input,
                ctx,
                spec: parse::<TransformSpec>(spec)?,
            }
        } else {
            let shaping_v2 = self.ctx.patched(DATA_SHAPING_V2_PATCH);
            operation(&node.kind, data, shaping_v2)?
        };
        let request = ShapeInput { org_id, operation };
        step.input = shape_input_summary(&request)?;
        // Replay recomputes inline results and the decision to externalize them.
        // Any behavior change to inline flows_data operations or
        // DEFAULT_EXTERNALIZE_THRESHOLD_BYTES MUST use a new Temporal patch ID.
        if self.ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) && inline(&request.operation)? {
            flows_data::validate_org_id(&request.org_id).map_err(|_| INVALID)?;
            let output = if self.ctx.patched(DATA_SHAPING_V2_PATCH) {
                request.operation.compute()
            } else {
                request.operation.compute_legacy()
            }
            .map_err(|e| crate::activities::data_code(&e))?;
            return self.externalize_output(output, step).await.map(Output::out);
        }
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        self.ctx
            .execute_activity(FlowActivities::shape_data, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(self.ctx, e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_requires_bounded_unscoped_inputs_without_nested_references() {
        let n = DEFAULT_EXTERNALIZE_THRESHOLD_BYTES;
        let value = json!("é".repeat(n / 2 - 1));
        assert_eq!(json_size(&value, n).unwrap(), Some(n));
        assert_eq!(json_size(&value, n - 1).unwrap(), None);
        let compare = |a, b| {
            inline(&ShapeOperation::CompareDatasets {
                a,
                b,
                key_field: "id".into(),
            })
            .unwrap()
        };
        assert!(compare(json!([]), json!([])));
        assert!(!compare(value, json!([])));
        assert!(!compare(json!([]), json!([{"child":{"$blobRef":{}}}])));
        let dedupe = |scope_key, base_ctx| {
            inline(&ShapeOperation::Dedupe {
                input: json!([]),
                key_expr: "loop.item.id".into(),
                base_ctx,
                scope_key,
                ttl_sec: 60,
            })
            .unwrap()
        };
        assert!(dedupe(None, None));
        assert!(!dedupe(Some("shared".into()), None));
        assert!(!dedupe(None, Some(json!({"vars":{"$blobRef":{}}}))));
    }

    #[test]
    fn dedupe_field_rejects_expressions_before_parsing_the_key() {
        let mut config = Config::new();
        config.insert("items".into(), json!([]));
        config.insert("field".into(), json!("_account.User2.id_3"));
        let prepare =
            |config: &Config| operation(&NodeKind::Dedupe(config.clone()), &json!({}), true);
        let ShapeOperation::Dedupe { key_expr, .. } = prepare(&config).unwrap() else {
            panic!("expected dedupe");
        };
        assert_eq!(key_expr, "loop.item._account.User2.id_3");
        for field in [
            "a-b",
            "a+b",
            "a.__proto__",
            "constructor",
            "prototype.id",
            "id ",
            "lower(id)",
        ] {
            config.insert("field".into(), json!(field));
            assert_eq!(prepare(&config).err(), Some("DATA_ERROR"));
        }
        config.insert("keyExpr".into(), json!("lower(loop.item.id)"));
        assert_eq!(prepare(&config).err(), Some("DATA_ERROR"));
        config.remove("field");
        assert!(prepare(&config).is_ok());
    }

    #[test]
    fn shape_step_input_is_compact_and_distinguishes_same_size_payloads() {
        let summary = |id, version| {
            shape_input_summary(&ShapeInput {
                org_id: "org".into(),
                operation: ShapeOperation::Transform {
                    input: json!({"id":id,"body":"a".repeat(65_536)}),
                    ctx: json!({"vars":{"version":version,"detail":"b".repeat(65_536)}}),
                    spec: TransformSpec::default(),
                },
            })
            .unwrap()
        };
        let stored = summary(1, 1);
        assert!(serde_json::to_vec(&stored).unwrap().len() < 256);
        assert_eq!(stored, summary(1, 1));
        assert_ne!(stored, summary(2, 1));
        assert_ne!(stored, summary(1, 2));
    }
}
