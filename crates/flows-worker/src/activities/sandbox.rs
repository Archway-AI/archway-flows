use super::{FlowActivities, data_error, failure, hydrate};
use base64::{Engine, engine::general_purpose::STANDARD};
use flows_sandbox::{
    HARD_MAX_MODULE_BYTES, SandboxError, SandboxLimits, TransformSpec, compile_transform_to_wasm,
};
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
        let wasm = match (wasm_base64, transform_spec) {
            (Some(encoded), None) => {
                if encoded.len() > 4 * HARD_MAX_MODULE_BYTES.div_ceil(3) {
                    return Err(sandbox_error(SandboxError::ModuleTooLarge));
                }
                STANDARD
                    .decode(encoded)
                    .map_err(|_| sandbox_error(SandboxError::CompilationFailed))?
            }
            (None, Some(spec)) => compile_transform_to_wasm(&spec).map_err(sandbox_error)?,
            _ => return Err(failure("INVALID_CONFIG", true)),
        };
        let permit = self
            .tenant_limiter
            .try_acquire_or_wait(&org_id, self.tenant_acquire_timeout)
            .await
            .map_err(|err| failure(err.code(), false))?;
        let result = self
            .sandbox
            .execute(&wasm, input, limits.clamped())
            .await
            .map_err(sandbox_error)?;
        drop(permit);
        self.externalize(&org_id, result.output).await
    }
}
