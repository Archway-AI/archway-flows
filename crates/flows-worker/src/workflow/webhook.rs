use super::{Execution, Output, State, StepResult, template};
use flows_kernel::{ir::Config, validate::secrets};
use http::header::{HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WebhookResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

fn forbidden_header(name: &HeaderName) -> bool {
    let name = name.as_str();
    matches!(
        name,
        "content-length"
            | "transfer-encoding"
            | "cookie"
            | "set-cookie"
            | "connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
            | "location"
            | "refresh"
    ) || name.starts_with("proxy-")
        || name.starts_with("access-control-")
        || name.starts_with("x-forwarded-")
}

const WEBHOOK_STATUS_V1_PATCH: &str = "flows-webhook-status-v1";

impl WebhookResponse {
    fn evaluate(config: &Config, data: &Value, min_status: u64) -> StepResult<Self> {
        const INVALID: &str = "INVALID_WEBHOOK_RESPONSE";
        let field = |name: &str| config.get(name).map(|v| template(v, data)).transpose();
        let status = field("status")?
            .unwrap_or(json!(200))
            .as_u64()
            .filter(|n| (min_status..=599).contains(n))
            .ok_or(INVALID)? as u16;
        let headers = field("headers")?.unwrap_or_else(|| json!({}));
        let body = field("body")?.unwrap_or_default();
        let headers: BTreeMap<String, String> =
            serde_json::from_value(headers).map_err(|_| INVALID)?;
        for (name, value) in &headers {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| INVALID)?;
            HeaderValue::from_str(value).map_err(|_| INVALID)?;
            if forbidden_header(&name) || value.chars().any(char::is_control) {
                return Err(INVALID);
            }
        }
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
        let min_status = if self.ctx.patched(WEBHOOK_STATUS_V1_PATCH) {
            200
        } else {
            100
        };
        let response = WebhookResponse::evaluate(config, data, min_status)?;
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
    fn webhook_rejects_malformed_and_reserved_headers_after_evaluation() {
        let config = json!({"headers":{"$expr":"trigger.headers"}});
        let evaluate = |name: &str, value: &str| {
            WebhookResponse::evaluate(
                config.as_object().unwrap(),
                &json!({"trigger":{"headers":{(name):value}}}),
                200,
            )
        };
        for name in [
            "",
            "X Bad",
            "X:Bad",
            "X-Bad\r\n",
            "Content-Length",
            "transfer-Encoding",
            "Set-Cookie",
            "Cookie",
            "Connection",
            "Keep-Alive",
            "Upgrade",
            "TE",
            "trailer",
            "Location",
            "Refresh",
            "Proxy-Authenticate",
            "proxy-connection",
            "Access-Control-Allow-Origin",
            "ACCESS-CONTROL-EXPOSE-HEADERS",
            "X-Forwarded-For",
            "x-forwarded-proto",
        ] {
            assert_eq!(
                evaluate(name, "ok"),
                Err("INVALID_WEBHOOK_RESPONSE"),
                "{name:?}"
            );
        }
        for value in ["\r", "ok\n", "a\0b", "\t", "\x1f", "\x7f", "\u{85}"] {
            assert_eq!(
                evaluate("X-Test", value),
                Err("INVALID_WEBHOOK_RESPONSE"),
                "{value:?}"
            );
        }
        let valid = evaluate("X-Run", "abc 123").unwrap();
        assert_eq!(valid.headers["X-Run"], "abc 123");
    }

    #[test]
    fn only_valid_safe_webhook_responses_are_queryable() {
        for invalid in [
            json!({"status":99}),
            json!({"status":199}),
            json!({"status":600}),
            json!({"status":200.5}),
            json!({"headers":[]}),
            json!({"headers":{"X-Test":42}}),
        ] {
            assert_eq!(
                WebhookResponse::evaluate(invalid.as_object().unwrap(), &Value::Null, 200),
                Err("INVALID_WEBHOOK_RESPONSE")
            );
        }
        assert_eq!(
            WebhookResponse::evaluate(
                json!({"status":100}).as_object().unwrap(),
                &Value::Null,
                100
            )
            .unwrap()
            .status,
            100
        );
        let config = json!({"body":{"$expr":"trigger.response"}});
        for value in [
            json!({"Authorization":"raw"}),
            json!("sk_live_1234567890abcdef"),
        ] {
            assert_eq!(
                WebhookResponse::evaluate(
                    config.as_object().unwrap(),
                    &json!({"trigger":{"response":value}}),
                    200,
                ),
                Err("RAW_SECRET_IN_RESPONSE")
            );
        }
    }
}
