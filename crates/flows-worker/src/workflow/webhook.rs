use super::{Execution, Output, State, StepResult, template};
use flows_kernel::{ir::Config, validate::secrets};
use http::header::{HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::oneshot;

const MAX_WEBHOOK_WAITERS: usize = 10_000;
const MAX_WEBHOOK_WAITERS_PER_ORG: usize = 1_000;
const MAX_WEBHOOK_WAITERS_PER_WORKFLOW: usize = 64;
type WaiterKey = (String, String);

#[derive(Default)]
struct WaiterHub {
    total: usize,
    per_org: HashMap<String, usize>,
    entries: HashMap<WaiterKey, HashMap<u64, oneshot::Sender<String>>>,
}

impl WaiterHub {
    fn dec_org(&mut self, org_id: &str, count: usize) {
        self.total = self.total.saturating_sub(count);
        if let Some(org_count) = self.per_org.get_mut(org_id) {
            *org_count = org_count.saturating_sub(count);
            if *org_count == 0 {
                self.per_org.remove(org_id);
            }
        }
    }
}

fn waiter_hub() -> &'static Mutex<WaiterHub> {
    static HUB: OnceLock<Mutex<WaiterHub>> = OnceLock::new();
    HUB.get_or_init(|| Mutex::new(WaiterHub::default()))
}

pub(crate) struct WebhookWaiterGuard {
    key: WaiterKey,
    token: u64,
}

impl Drop for WebhookWaiterGuard {
    fn drop(&mut self) {
        if let Ok(mut hub) = waiter_hub().lock() {
            let removed = hub
                .entries
                .get_mut(&self.key)
                .is_some_and(|entries| entries.remove(&self.token).is_some());
            if removed {
                if hub.entries.get(&self.key).is_some_and(HashMap::is_empty) {
                    hub.entries.remove(&self.key);
                }
                let org_id = self.key.0.clone();
                hub.dec_org(&org_id, 1);
            }
        }
    }
}

pub(crate) fn register_waiter(
    org_id: &str,
    workflow_id: &str,
) -> Option<(WebhookWaiterGuard, oneshot::Receiver<String>)> {
    static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
    let mut hub = waiter_hub().lock().ok()?;
    let key = (org_id.to_owned(), workflow_id.to_owned());
    let org_count = hub.per_org.get(org_id).copied().unwrap_or(0);
    let wf_count = hub.entries.get(&key).map_or(0, HashMap::len);
    if hub.total >= MAX_WEBHOOK_WAITERS
        || org_count >= MAX_WEBHOOK_WAITERS_PER_ORG
        || wf_count >= MAX_WEBHOOK_WAITERS_PER_WORKFLOW
    {
        return None;
    }
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    hub.entries
        .entry(key.clone())
        .or_default()
        .insert(token, tx);
    hub.total += 1;
    *hub.per_org.entry(org_id.to_owned()).or_insert(0) += 1;
    Some((WebhookWaiterGuard { key, token }, rx))
}

pub(crate) fn notify_waiters(org_id: &str, workflow_id: &str, run_id: &str) {
    let senders = waiter_hub().lock().ok().and_then(|mut hub| {
        let removed = hub
            .entries
            .remove(&(org_id.to_owned(), workflow_id.to_owned()))?;
        hub.dec_org(org_id, removed.len());
        Some(removed)
    });
    if let Some(entries) = senders {
        for (_, tx) in entries {
            let _ = tx.send(run_id.to_owned());
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WebhookResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

pub(super) fn sanitize_webhook_response(mut response: WebhookResponse) -> WebhookResponse {
    crate::control_plane::sanitize_output(&mut response.body);
    let mut header_map = serde_json::Map::with_capacity(response.headers.len());
    for (k, v) in response.headers {
        header_map.insert(k, Value::String(v));
    }
    let mut header_val = Value::Object(header_map);
    crate::control_plane::sanitize_output(&mut header_val);
    let mut headers = BTreeMap::new();
    if let Value::Object(map) = header_val {
        for (k, v) in map {
            if let Value::String(s) = v {
                headers.insert(k, s);
            }
        }
    }
    response.headers = headers;
    response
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
        let sanitized = sanitize_webhook_response(response);
        let first = self.ctx.state_mut(|state| {
            let slot = &mut state.flow_mut().webhook_response;
            if slot.is_some() {
                return false;
            }
            *slot = Some(sanitized);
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

    #[test]
    fn waiter_hub_enforces_workflow_and_org_caps_and_restores_on_drop() {
        let org = "cap-test-org";
        let wf = "cap-test-wf";
        let mut guards = Vec::new();
        for _ in 0..MAX_WEBHOOK_WAITERS_PER_WORKFLOW {
            guards.push(register_waiter(org, wf).expect("within workflow cap"));
        }
        assert!(register_waiter(org, wf).is_none(), "exceeds workflow cap");
        guards.pop();
        assert!(
            register_waiter(org, wf).is_some(),
            "dropping a guard restores capacity"
        );
        drop(guards);

        let mut org_guards = Vec::new();
        for i in 0..MAX_WEBHOOK_WAITERS_PER_ORG {
            org_guards.push(
                register_waiter("org-cap-tenant", &format!("wf-{i}")).expect("within org cap"),
            );
        }
        assert!(
            register_waiter("org-cap-tenant", "wf-overflow").is_none(),
            "exceeds per-org cap"
        );
        assert!(
            register_waiter("other-tenant", "wf-1").is_some(),
            "other tenant remains unaffected"
        );
        drop(org_guards);
        assert!(
            register_waiter("org-cap-tenant", "wf-recovered").is_some(),
            "dropping org guards restores per-org capacity"
        );
    }

    #[test]
    fn sanitize_webhook_response_redacts_sensitive_body_and_headers() {
        let mut headers = BTreeMap::new();
        headers.insert("X-Safe".into(), "ok".into());
        headers.insert("X-Api-Token".into(), "opaque-token".into());
        headers.insert("X-Echo".into(), "Bearer secret-token-1234567890".into());
        let resp = WebhookResponse {
            status: 200,
            headers,
            body: json!({
                "ok": true,
                "access_token": "should-drop",
                "nested": "Bearer secret-token-1234567890"
            }),
        };
        let sanitized = sanitize_webhook_response(resp);
        assert_eq!(sanitized.status, 200);
        assert_eq!(sanitized.headers.len(), 1);
        assert_eq!(sanitized.headers["X-Safe"], "ok");
        assert_eq!(sanitized.body["ok"], true);
        assert!(sanitized.body.get("access_token").is_none());
        assert_eq!(sanitized.body["nested"], Value::Null);
    }
}
