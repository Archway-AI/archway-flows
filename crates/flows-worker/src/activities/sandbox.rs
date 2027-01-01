use super::{FlowActivities, data_error, failure, failure_with_message, hydrate};
use flows_sandbox::{JsSource, SandboxError, SandboxFailure, SandboxLimits, TransformSpec};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{future::Future, time::Duration};
use temporalio_sdk::activities::ActivityError;

#[derive(Clone, Serialize, Deserialize)]
pub struct SandboxRunInput {
    pub org_id: String,
    pub wasm_base64: Option<String>,
    pub transform_spec: Option<TransformSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub js_source: Option<JsSource>,
    pub input: Value,
    pub limits: SandboxLimits,
}

fn sandbox_error(error: SandboxError) -> ActivityError {
    failure(error.code(), true)
}

fn sandbox_failure(err: SandboxFailure) -> ActivityError {
    let code = err.code();
    match err.detail {
        Some(detail) => failure_with_message(code, detail, true),
        None => failure(code, true),
    }
}

impl FlowActivities {
    #[cfg(test)]
    pub(super) async fn run_sandbox(
        &self,
        request: SandboxRunInput,
    ) -> Result<Value, ActivityError> {
        self.run_sandbox_with_cancel(request, std::future::pending(), false)
            .await
    }

    pub(super) async fn run_sandbox_with_cancel(
        &self,
        request: SandboxRunInput,
        cancelled: impl Future<Output = ()>,
        is_local: bool,
    ) -> Result<Value, ActivityError> {
        let SandboxRunInput {
            org_id,
            wasm_base64,
            transform_spec,
            js_source,
            input,
            limits,
        } = request;
        let input = hydrate(&*self.blob_store, &org_id, input)
            .await
            .map_err(data_error)?;
        let acquire_timeout = if is_local {
            self.tenant_acquire_timeout.min(Duration::from_millis(250))
        } else {
            self.tenant_acquire_timeout
        };
        let permit = self
            .tenant_limiter
            .try_acquire_or_wait(&org_id, acquire_timeout)
            .await
            .map_err(|err| failure(err.code(), false))?;
        let limits = limits.clamped();
        let exec = async {
            match (wasm_base64, transform_spec, js_source) {
                (Some(encoded), None, None) => self
                    .sandbox
                    .execute_base64_with_guard(&encoded, input, limits, permit)
                    .await
                    .map_err(sandbox_error),
                (None, Some(spec), None) => self
                    .sandbox
                    .execute_transform_with_guard(&spec, input, limits, permit)
                    .await
                    .map_err(sandbox_error),
                (None, None, Some(source)) => self
                    .sandbox
                    .execute_js_with_guard_detailed(&source, input, limits, permit)
                    .await
                    .map_err(sandbox_failure),
                _ => {
                    drop(permit);
                    Err(failure("INVALID_CONFIG", true))
                }
            }
        };
        let result = tokio::select! {
            biased;
            _ = cancelled => return Err(ActivityError::cancelled()),
            res = exec => res?,
        };
        self.externalize(&org_id, result.output).await
    }
}
