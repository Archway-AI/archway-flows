use super::{Execution, Output, State, Step, StepResult, template};
use crate::activities::{ExternalizeInput, FlowActivities, ShapeInput, ShapeOperation};
use flows_data::{DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, TransformSpec};
use flows_kernel::{
    expr::{expr_uses_trigger, extract_step_refs, parse_expr},
    ir::{Config, NodeKind, NodeSpec},
    validate::dedupe_field_expr,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const INVALID: &str = "DATA_ERROR";
const TRANSFORM_FIELDS: &[&str] = &["fields", "pick", "omit", "merge", "rename"];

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

// Forward only the referenced steps. Unrelated blobs should never be read by a transform.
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

fn operation(kind: &NodeKind, data: &Value) -> StepResult<ShapeOperation> {
    let input =
        |config: &Config, aliases: &[&str]| template(field(config, aliases).ok_or(INVALID)?, data);
    let items = |config| input(config, &["input", "items"]);
    Ok(match kind {
        NodeKind::SplitOut(config) => ShapeOperation::SplitOut {
            input: input(config, &["input", "source"])?,
            spec: parse(select(config, &["path", "includeParentFields", "maxItems"]))?,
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
    // Stream the activity JSON into the digest without copying the input or context.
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
        if serde_json::to_vec(&value).map_err(|_| INVALID)?.len()
            <= DEFAULT_EXTERNALIZE_THRESHOLD_BYTES
        {
            return Ok(value);
        }
        let request = ExternalizeInput {
            org_id: self.run.org_id.clone(),
            value,
            threshold_bytes: Some(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
        };
        let mut options = self.run.options(None);
        options.cancellation_token = Some(step.cancel.clone());
        self.ctx
            .execute_activity(FlowActivities::externalize_blob, request, options)
            .await
            .map_err(|e| step.activity_error(e))
    }

    pub(super) async fn shape(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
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
                if serde_json::to_vec(&input).map_err(|_| INVALID)?.len()
                    <= DEFAULT_EXTERNALIZE_THRESHOLD_BYTES
                {
                    return Ok(Output::out(input));
                }
                let request = ExternalizeInput {
                    org_id,
                    value: input,
                    threshold_bytes: Some(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
                };
                return self
                    .ctx
                    .execute_activity(FlowActivities::externalize_blob, request, options)
                    .await
                    .map(Output::out)
                    .map_err(|e| step.activity_error(e));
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
            operation(&node.kind, data)?
        };
        let request = ShapeInput { org_id, operation };
        step.input = shape_input_summary(&request)?;
        self.ctx
            .execute_activity(FlowActivities::shape_data, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_field_rejects_expressions_before_parsing_the_key() {
        let mut config = Config::new();
        config.insert("items".into(), json!([]));
        config.insert("field".into(), json!("_account.User2.id_3"));
        let prepare = |config: &Config| operation(&NodeKind::Dedupe(config.clone()), &json!({}));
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
