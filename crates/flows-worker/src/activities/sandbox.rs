use super::{FlowActivities, data_error, failure, hydrate};
use flows_sandbox::{SandboxError, SandboxLimits, TransformSpec};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use temporalio_sdk::activities::ActivityError;

#[derive(Serialize, Deserialize)]
pub struct SandboxRunInput {
    pub org_id: String,
    pub wasm_base64: Option<String>,
    pub transform_spec: Option<TransformSpec>,
    pub input: Value,
    pub limits: SandboxLimits,
}

fn sandbox_error(error: SandboxError) -> ActivityError {
    failure(error.code(), true)
}

impl FlowActivities {
    pub(super) async fn run_sandbox(
        &self,
        request: SandboxRunInput,
    ) -> Result<Value, ActivityError> {
        let SandboxRunInput {
            org_id,
            wasm_base64,
            transform_spec,
            input,
            limits,
        } = request;
        let input = hydrate(&*self.blob_store, &org_id, input)
            .await
            .map_err(data_error)?;
        let permit = self
            .tenant_limiter
            .try_acquire_or_wait(&org_id, self.tenant_acquire_timeout)
            .await
            .map_err(|err| failure(err.code(), false))?;
        let limits = limits.clamped();
        let result = match (wasm_base64, transform_spec) {
            (Some(encoded), None) => self.sandbox.execute_base64(&encoded, input, limits).await,
            (None, Some(spec)) => self.sandbox.execute_transform(&spec, input, limits).await,
            _ => return Err(failure("INVALID_CONFIG", true)),
        }
        .map_err(sandbox_error)?;
        drop(permit);
        self.externalize(&org_id, result.output).await
    }
}
