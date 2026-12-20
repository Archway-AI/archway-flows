use super::{Execution, Output, State, StepResult, template};
use flows_kernel::{ir::Config, validate::secrets};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WebhookResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

impl WebhookResponse {
    fn evaluate(config: &Config, data: &Value) -> StepResult<Self> {
        const INVALID: &str = "INVALID_WEBHOOK_RESPONSE";
        let field = |name: &str| config.get(name).map(|v| template(v, data)).transpose();
        let status = field("status")?
            .unwrap_or(json!(200))
            .as_u64()
            .filter(|n| (100..=599).contains(n))
            .ok_or(INVALID)? as u16;
        let headers = field("headers")?.unwrap_or_else(|| json!({}));
        let body = field("body")?.unwrap_or_default();
        let headers: BTreeMap<String, String> =
            serde_json::from_value(headers).map_err(|_| INVALID)?;
        secrets::inspect(&json!({"headers":headers, "body":body}))
            .map_err(|_| "RAW_SECRET_IN_RESPONSE")?;
        Ok(Self {
            status,
            headers,
            body,
        })
    }
}

impl<W: State> Execution<'_, W> {
    pub(super) fn respond(&self, config: &Config, data: &Value) -> StepResult<Output> {
        let response = WebhookResponse::evaluate(config, data)?;
        let mut output = json!(response);
        let first = self.ctx.state_mut(|state| {
            let slot = &mut state.flow_mut().webhook_response;
            if slot.is_some() {
                return false;
            }
            *slot = Some(response);
            true
        });
        output["responded"] = Value::Bool(first);
        Ok(Output::out(output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_valid_safe_webhook_responses_are_queryable() {
        for invalid in [
            json!({"status":99}),
            json!({"status":600}),
            json!({"status":200.5}),
            json!({"headers":[]}),
            json!({"headers":{"X-Test":42}}),
        ] {
            assert_eq!(
                WebhookResponse::evaluate(invalid.as_object().unwrap(), &Value::Null),
                Err("INVALID_WEBHOOK_RESPONSE")
            );
        }
        let config = json!({"body":{"$expr":"trigger.response"}});
        for value in [
            json!({"Authorization":"raw"}),
            json!("sk_live_1234567890abcdef"),
        ] {
            assert_eq!(
                WebhookResponse::evaluate(
                    config.as_object().unwrap(),
                    &json!({"trigger":{"response":value}})
                ),
                Err("RAW_SECRET_IN_RESPONSE")
            );
        }
    }
}
