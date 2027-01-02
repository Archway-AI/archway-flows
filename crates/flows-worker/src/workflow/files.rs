use flows_kernel::ir::{Config, NodeSpec};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use temporalio_common::ActivityCloseTimeouts;

use super::{Execution, Output, State, Step, StepResult, data::json_size, template};
use crate::activities::{FileTransformInput, FlowActivities};

const INVALID: &str = "INVALID_FILE_TRANSFORM";
const MIN_ACTIVITY_TIMEOUT: Duration = Duration::from_secs(120);

fn string_field(config: &Config, name: &str, data: &Value) -> StepResult<Option<String>> {
    match config.get(name).map(|v| template(v, data)).transpose()? {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(INVALID),
    }
}

fn limit_field(config: &Config, name: &str, data: &Value) -> StepResult<Option<u64>> {
    match config.get(name).map(|v| template(v, data)).transpose()? {
        None => Ok(None),
        Some(value) => value.as_u64().map(Some).ok_or(INVALID),
    }
}

fn derived_key(workflow_id: &str, run_id: &str, node_id: &str, data: &Value) -> String {
    let item = data.pointer("/loop/index").and_then(Value::as_u64);
    let scope = json!([workflow_id, run_id, node_id, item]).to_string();
    format!("ff:{}", hex::encode(Sha256::digest(scope.as_bytes())))
}

fn summary(input: &FileTransformInput) -> Value {
    let source = input.source.as_ref().map(|source| {
        source.pointer("/$blob/sha256").cloned().unwrap_or_else(|| {
            json!(match source {
                Value::String(_) => "string",
                Value::Array(_) => "array",
                Value::Object(_) => "object",
                _ => "scalar",
            })
        })
    });
    json!({
        "operation": input.operation,
        "source": source,
        "outputMode": input.output_mode,
        "hasUrl": input.url.is_some(),
    })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn file_transform(
        &self,
        node: &NodeSpec,
        config: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let operation = string_field(config, "operation", data)?.ok_or(INVALID)?;
        let mut source = config
            .get("source")
            .map(|value| template(value, data))
            .transpose()?;
        let options = match config
            .get("options")
            .map(|v| template(v, data))
            .transpose()?
        {
            None => Map::new(),
            Some(Value::Object(map)) => map,
            Some(_) => return Err(INVALID),
        };
        let key = if operation == "blob_put" {
            Some(
                match super::step::idempotency_key_with_ecma(node, data, || {
                    self.ctx
                        .patched(super::step::ECMA_WHITESPACE_STEP_LLM_V1_PATCH)
                })? {
                    Some(key) => key,
                    None => {
                        let info = self.ctx.info();
                        derived_key(info.workflow_id(), info.run_id(), &node.id, data)
                    }
                },
            )
        } else {
            None
        };
        if let Some(value) = &source
            && value.get("$blob").is_none()
            && json_size(value, flows_data::DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)?.is_none()
        {
            source = Some(self.externalize_output(value.clone(), step).await?);
        }
        let request = FileTransformInput {
            org_id: self.run.org_id.clone(),
            operation,
            source,
            url: string_field(config, "url", data)?,
            credential_ref: string_field(config, "credentialRef", data)?,
            options,
            output_mode: string_field(config, "outputMode", data)?,
            max_input_bytes: limit_field(config, "maxInputBytes", data)?,
            max_output_bytes: limit_field(config, "maxOutputBytes", data)?,
            idempotency_key: key,
        };
        step.input = summary(&request);
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        options.close_timeouts =
            ActivityCloseTimeouts::StartToClose(self.run.timeout().max(MIN_ACTIVITY_TIMEOUT));
        self.ctx
            .execute_activity(FlowActivities::file_transform, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(self.ctx, e))
    }
}
