use std::{
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use flows_data::{DataError, DedupeDecision, DedupeStore};
use flows_kernel::{canonical::MAX_SAFE_INTEGER, validate::secrets::contains_secret};
use hmac::{Hmac, Mac};
use regex::RegexSet;
use reqwest::{Client, StatusCode};
use serde_json::Value;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use thiserror::Error;
use time::OffsetDateTime;

pub fn unix_secs_now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn digest(secret: &str, method: &str, path: &str, body: &[u8], timestamp: i64) -> [u8; 32] {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(format!("{timestamp}.{} {path}\n", method.to_ascii_uppercase()).as_bytes());
    mac.update(body);
    mac.finalize().into_bytes().into()
}

pub fn derive_org_internal_key(secret: &str, org_id: &str) -> String {
    if secret.is_empty() || org_id.is_empty() {
        return String::new();
    }
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(format!("archway.flows.org_key.v1:{org_id}").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn sign_internal_org_request(
    secret: &str,
    org_id: &str,
    method: &str,
    path: &str,
    body: &[u8],
    timestamp: i64,
) -> String {
    let subkey = derive_org_internal_key(secret, org_id);
    sign_internal_request(&subkey, method, path, body, timestamp)
}

pub fn verify_internal_org_signature(
    secret: &str,
    org_id: &str,
    method: &str,
    path: &str,
    body: &[u8],
    signature: &str,
    now: i64,
) -> bool {
    let subkey = derive_org_internal_key(secret, org_id);
    verify_internal_signature(&subkey, method, path, body, signature, now)
}

pub fn sign_internal_request(
    secret: &str,
    method: &str,
    path: &str,
    body: &[u8],
    timestamp: i64,
) -> String {
    if secret.is_empty() || !(0..=MAX_SAFE_INTEGER).contains(&timestamp) {
        return String::new();
    }
    let signature = hex::encode(digest(secret, method, path, body, timestamp));
    format!("t={timestamp},v1={signature}")
}

pub fn verify_internal_signature(
    secret: &str,
    method: &str,
    path: &str,
    body: &[u8],
    signature: &str,
    now: i64,
) -> bool {
    if secret.is_empty() {
        return false;
    }
    let mut timestamp = None;
    let mut signatures = Vec::new();
    for part in signature.split(',') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "t" => {
                if timestamp.is_some() || !value.bytes().all(|b| b.is_ascii_digit()) {
                    return false;
                }
                let Ok(t) = value.parse::<i64>() else {
                    return false;
                };
                if t > MAX_SAFE_INTEGER || t.abs_diff(now) > 300 {
                    return false;
                }
                timestamp = Some(t);
            }
            "v1" => {
                let mut bytes = [0; 32];
                if hex::decode_to_slice(value, &mut bytes).is_ok() {
                    signatures.push(bytes);
                }
            }
            _ => {}
        }
    }
    let Some(timestamp) = timestamp else {
        return false;
    };
    let expected = digest(secret, method, path, body, timestamp);
    signatures
        .iter()
        .any(|actual| bool::from(expected.ct_eq(actual)))
}

static EXTRA_OUTPUT_SECRETS: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([r"war_v1\.", r"(?i)\b(?:Bearer|Basic)\s+\S+"])
        .expect("valid output sanitizer expressions")
});

fn is_secret_value(text: &str) -> bool {
    contains_secret(text) || EXTRA_OUTPUT_SECRETS.is_match(text)
}

fn sensitive(key: &str) -> bool {
    if matches!(
        key,
        "__proto__" | "constructor" | "prototype" | "$expr" | "$secretRef"
    ) {
        return true;
    }
    let name = key.replace(['-', '_'], "").to_ascii_lowercase();
    [
        "authorization",
        "cookie",
        "passwd",
        "password",
        "passphrase",
        "secret",
        "token",
        "apikey",
        "privatekey",
    ]
    .iter()
    .any(|suffix| name.ends_with(suffix))
        || is_secret_value(key)
}

pub fn sanitize_output(value: &mut Value) {
    match value {
        Value::String(s) if is_secret_value(s) => *value = Value::Null,
        Value::Object(map) => {
            map.retain(|key, _| !sensitive(key));
            map.values_mut().for_each(sanitize_output);
        }
        Value::Array(items) => items.iter_mut().for_each(sanitize_output),
        _ => {}
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PollCursorState {
    pub cursor: Option<String>,
    pub revision: u64,
}

#[derive(Debug, Error)]
pub enum ControlPlaneError {
    #[error("invalid step request")]
    InvalidRequest,
    #[error("step request failed")]
    Transport,
    #[error("control plane HTTP {0}")]
    Rejected(StatusCode),
    #[error("run registration blocked by reentry policy")]
    ReentryBlocked,
}

const BATCH_UNKNOWN: u8 = 0;
const BATCH_SUPPORTED: u8 = 1;
const BATCH_UNSUPPORTED: u8 = 2;

#[derive(Clone)]
pub struct ControlPlaneClient {
    http: Client,
    url: String,
    secret: String,
    batch_support: Arc<AtomicU8>,
}

impl ControlPlaneClient {
    pub fn new(url: &str, secret: &str) -> Result<Self, reqwest::Error> {
        crate::init_crypto_provider();
        Ok(Self {
            http: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(12))
                .pool_max_idle_per_host(32)
                .tcp_nodelay(true)
                .build()?,
            url: url.trim_end_matches('/').to_owned(),
            secret: secret.to_owned(),
            batch_support: Arc::new(AtomicU8::new(BATCH_UNKNOWN)),
        })
    }

    pub async fn record_step(
        &self,
        org_id: &str,
        run_id: &str,
        mut body: Value,
    ) -> Result<(), ControlPlaneError> {
        if !body.is_object() {
            return Err(ControlPlaneError::InvalidRequest);
        }
        body["org_id"] = org_id.into();
        body["run_id"] = run_id.into();
        if let Some(output) = body.get_mut("output_json") {
            sanitize_output(output);
        }
        let response = self.post_steps(org_id, run_id, "", &body).await?;
        let status = response.status();
        if status == StatusCode::OK
            || (status == StatusCode::CONFLICT
                && response
                    .json::<Value>()
                    .await
                    .is_ok_and(|v| v["error"] == "step_already_terminal"))
        {
            Ok(())
        } else {
            Err(ControlPlaneError::Rejected(status))
        }
    }

    pub async fn record_steps_batch(
        &self,
        org_id: &str,
        run_id: &str,
        mut steps: Vec<Value>,
    ) -> Result<(), ControlPlaneError> {
        if !(1..=64).contains(&steps.len()) {
            return Err(ControlPlaneError::InvalidRequest);
        }
        for step in &mut steps {
            if !step.is_object()
                || step.get("org_id").is_some_and(|v| v != org_id)
                || step.get("run_id").is_some_and(|v| v != run_id)
            {
                return Err(ControlPlaneError::InvalidRequest);
            }
            if let Some(output) = step.get_mut("output_json") {
                sanitize_output(output);
            }
        }
        if self.batch_support.load(Ordering::Acquire) == BATCH_UNSUPPORTED {
            for step in steps {
                self.record_step(org_id, run_id, step).await?;
            }
            return Ok(());
        }
        #[derive(serde::Serialize)]
        struct Batch<'a> {
            org_id: &'a str,
            run_id: &'a str,
            steps: &'a [Value],
        }
        let body = Batch {
            org_id,
            run_id,
            steps: &steps,
        };
        let response = match self.post_steps(org_id, run_id, "/batch", &body).await {
            Ok(response) => response,
            Err(ControlPlaneError::Transport)
                if self.batch_support.load(Ordering::Acquire) == BATCH_UNKNOWN =>
            {
                // An HTTP/1.1 server without /steps/batch can reply 404 and close
                // the socket before draining a large body, causing a write RST.
                for step in steps {
                    self.record_step(org_id, run_id, step).await?;
                }
                let _ = self.batch_support.compare_exchange(
                    BATCH_UNKNOWN,
                    BATCH_UNSUPPORTED,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                return Ok(());
            }
            Err(err) => return Err(err),
        };
        match response.status() {
            StatusCode::OK => {
                self.batch_support.store(BATCH_SUPPORTED, Ordering::Release);
                Ok(())
            }
            StatusCode::NOT_FOUND => {
                if response
                    .json::<Value>()
                    .await
                    .is_ok_and(|v| v["error"] == "not_found")
                {
                    return Err(ControlPlaneError::Rejected(StatusCode::NOT_FOUND));
                }
                let _ = self.batch_support.compare_exchange(
                    BATCH_UNKNOWN,
                    BATCH_UNSUPPORTED,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                for step in steps {
                    self.record_step(org_id, run_id, step).await?;
                }
                Ok(())
            }
            status => Err(ControlPlaneError::Rejected(status)),
        }
    }

    pub async fn check_and_mark_dedupe(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        owner_id: Option<&str>,
    ) -> Result<bool, ControlPlaneError> {
        if self.secret.is_empty()
            || org_id.is_empty()
            || scope_key.is_empty()
            || scope_key.len() > 128
            || key_hash.is_empty()
            || key_hash.len() > 128
            || ttl_sec == 0
            || ttl_sec > 31_536_000
        {
            return Err(ControlPlaneError::InvalidRequest);
        }
        let valid_seg = |s: &str| {
            s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
                && s != "."
                && s != ".."
        };
        if !valid_seg(org_id) || !valid_seg(scope_key) || !valid_seg(key_hash) {
            return Err(ControlPlaneError::InvalidRequest);
        }
        let path = format!("/internal/dedupe/{org_id}/{scope_key}/{key_hash}");
        let mut payload = serde_json::json!({ "ttlSec": ttl_sec });
        if let Some(owner) = owner_id {
            payload["ownerId"] = Value::String(owner.to_owned());
        }
        let bytes = serde_json::to_vec(&payload).map_err(|_| ControlPlaneError::InvalidRequest)?;
        let signature = sign_internal_request(&self.secret, "POST", &path, &bytes, unix_secs_now());
        let response = self
            .http
            .post(format!("{}{path}", self.url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        if response.status() != StatusCode::OK {
            return Err(ControlPlaneError::Rejected(response.status()));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        body.get("duplicate")
            .and_then(Value::as_bool)
            .ok_or(ControlPlaneError::Transport)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn register_run(
        &self,
        org_id: &str,
        flow_slug: &str,
        flow_version_id: &str,
        workflow_id: &str,
        run_id: &str,
        trigger_event_id: &str,
        mut trigger_payload: Value,
        person_key: Option<&str>,
        parent_run_record_id: Option<&str>,
        cancel_on_withdrawal: Option<bool>,
        is_embedded_child: Option<bool>,
    ) -> Result<String, ControlPlaneError> {
        if self.secret.is_empty()
            || org_id.trim().is_empty()
            || flow_slug.trim().is_empty()
            || flow_version_id.trim().is_empty()
            || workflow_id.trim().is_empty()
            || run_id.trim().is_empty()
        {
            return Err(ControlPlaneError::InvalidRequest);
        }
        sanitize_output(&mut trigger_payload);
        let path = "/internal/runs/register";
        let mut payload = serde_json::json!({
            "org_id": org_id,
            "flow_slug": flow_slug,
            "flow_version_id": flow_version_id,
            "workflow_id": workflow_id,
            "run_id": run_id,
            "trigger_event_id": trigger_event_id,
            "trigger_payload_json": trigger_payload,
        });
        if let Some(person) = person_key.filter(|p| !p.trim().is_empty()) {
            payload["person_key"] = Value::String(person.to_owned());
        }
        if let Some(parent) = parent_run_record_id.filter(|p| !p.trim().is_empty()) {
            payload["parent_run_record_id"] = Value::String(parent.to_owned());
        }
        if let Some(cancel) = cancel_on_withdrawal {
            payload["cancel_on_withdrawal"] = Value::Bool(cancel);
        }
        if let Some(embedded) = is_embedded_child {
            payload["is_embedded_child"] = Value::Bool(embedded);
        }
        let bytes = serde_json::to_vec(&payload).map_err(|_| ControlPlaneError::InvalidRequest)?;
        let signature = sign_internal_request(&self.secret, "POST", path, &bytes, unix_secs_now());
        let response = self
            .http
            .post(format!("{}{path}", self.url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        if response.status() != StatusCode::OK {
            return Err(ControlPlaneError::Rejected(response.status()));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        if body.get("skipped").and_then(Value::as_bool) == Some(true)
            && body.get("reason").and_then(Value::as_str) == Some("reentry_blocked")
        {
            return Err(ControlPlaneError::ReentryBlocked);
        }
        body.get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
            .ok_or(ControlPlaneError::Transport)
    }

    pub async fn get_poll_cursor(
        &self,
        org_id: &str,
        flow_slug: &str,
        flow_id: &str,
        flow_version_id: &str,
    ) -> Result<PollCursorState, ControlPlaneError> {
        let valid_seg = |s: &str| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                && s != "."
                && s != ".."
        };
        if self.secret.is_empty()
            || !valid_seg(org_id)
            || !valid_seg(flow_slug)
            || flow_id.trim().is_empty()
            || flow_version_id.trim().is_empty()
        {
            return Err(ControlPlaneError::InvalidRequest);
        }
        let path = format!("/internal/triggers/poll/{org_id}/{flow_slug}/cursor");
        let payload = serde_json::json!({
            "flowId": flow_id,
            "flowVersionId": flow_version_id,
        });
        let bytes = serde_json::to_vec(&payload).map_err(|_| ControlPlaneError::InvalidRequest)?;
        let signature =
            sign_internal_org_request(&self.secret, org_id, "POST", &path, &bytes, unix_secs_now());
        let response = self
            .http
            .post(format!("{}{path}", self.url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        if response.status() != StatusCode::OK {
            return Err(ControlPlaneError::Rejected(response.status()));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        let cursor = match body.get("cursor") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return Err(ControlPlaneError::Transport),
        };
        let revision = body.get("revision").and_then(Value::as_u64).unwrap_or(0);
        Ok(PollCursorState { cursor, revision })
    }

    pub async fn submit_poll_batch(
        &self,
        org_id: &str,
        flow_slug: &str,
        mut body: Value,
    ) -> Result<Value, ControlPlaneError> {
        let valid_seg = |s: &str| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                && s != "."
                && s != ".."
        };
        if self.secret.is_empty()
            || !valid_seg(org_id)
            || !valid_seg(flow_slug)
            || !body.is_object()
        {
            return Err(ControlPlaneError::InvalidRequest);
        }
        sanitize_output(&mut body);
        let path = format!("/internal/triggers/poll/{org_id}/{flow_slug}");
        let bytes = serde_json::to_vec(&body).map_err(|_| ControlPlaneError::InvalidRequest)?;
        let signature =
            sign_internal_org_request(&self.secret, org_id, "POST", &path, &bytes, unix_secs_now());
        let response = self
            .http
            .post(format!("{}{path}", self.url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        let status = response.status();
        if status != StatusCode::OK && status != StatusCode::ACCEPTED {
            return Err(ControlPlaneError::Rejected(status));
        }
        response
            .json::<Value>()
            .await
            .map_err(|_| ControlPlaneError::Transport)
    }

    async fn post_steps(
        &self,
        org_id: &str,
        run_id: &str,
        suffix: &str,
        body: &impl serde::Serialize,
    ) -> Result<reqwest::Response, ControlPlaneError> {
        if self.secret.is_empty()
            || run_id.is_empty()
            || !run_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(ControlPlaneError::InvalidRequest);
        }
        let path = format!("/internal/runs/{run_id}/steps{suffix}");
        let bytes = serde_json::to_vec(body).map_err(|_| ControlPlaneError::InvalidRequest)?;
        let signature = sign_internal_request(&self.secret, "POST", &path, &bytes, unix_secs_now());
        let mut response = self
            .http
            .post(format!("{}{path}", self.url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(|_| ControlPlaneError::Transport)?;
        if response.status() == StatusCode::OK {
            // Drain the small acknowledgement so reqwest can reuse this connection.
            while response
                .chunk()
                .await
                .map_err(|_| ControlPlaneError::Transport)?
                .is_some()
            {}
        }
        Ok(response)
    }
}

#[derive(Clone)]
pub struct ControlPlaneDedupeStore {
    client: ControlPlaneClient,
}

impl ControlPlaneDedupeStore {
    pub fn new(client: ControlPlaneClient) -> Self {
        Self { client }
    }
}

fn map_dedupe_error(error: ControlPlaneError) -> DataError {
    match error {
        ControlPlaneError::Transport => DataError::BackendUnavailable,
        ControlPlaneError::Rejected(status)
            if status.is_server_error()
                || status == StatusCode::TOO_MANY_REQUESTS
                || status == StatusCode::REQUEST_TIMEOUT =>
        {
            DataError::BackendUnavailable
        }
        ControlPlaneError::InvalidRequest
        | ControlPlaneError::Rejected(_)
        | ControlPlaneError::ReentryBlocked => DataError::InvalidKey,
    }
}

#[async_trait]
impl DedupeStore for ControlPlaneDedupeStore {
    async fn check_and_mark(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
    ) -> Result<DedupeDecision, DataError> {
        let duplicate = self
            .client
            .check_and_mark_dedupe(org_id, scope_key, key_hash, ttl_sec, None)
            .await
            .map_err(map_dedupe_error)?;
        Ok(if duplicate {
            DedupeDecision::Duplicate
        } else {
            DedupeDecision::Unique
        })
    }

    async fn check_and_mark_owned(
        &self,
        org_id: &str,
        scope_key: &str,
        key_hash: &str,
        ttl_sec: u64,
        owner_id: &str,
    ) -> Result<DedupeDecision, DataError> {
        let duplicate = self
            .client
            .check_and_mark_dedupe(org_id, scope_key, key_hash, ttl_sec, Some(owner_id))
            .await
            .map_err(map_dedupe_error)?;
        Ok(if duplicate {
            DedupeDecision::Duplicate
        } else {
            DedupeDecision::Unique
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::post};
    use serde_json::json;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[tokio::test]
    async fn batch_falls_back_only_when_the_route_is_missing() {
        for (body, expected_singles) in [
            (r#"{"ok":false,"error":"not_found"}"#, 0),
            (r#"{"error":"not_found"}"#, 0),
            ("404 Not Found", 2),
        ] {
            let singles = Arc::new(AtomicUsize::new(0));
            let count = singles.clone();
            let router = Router::new()
                .route(
                    "/internal/runs/run/steps/batch",
                    post(async move || (StatusCode::NOT_FOUND, body)),
                )
                .route(
                    "/internal/runs/run/steps",
                    post(async move || {
                        count.fetch_add(1, Ordering::Relaxed);
                        StatusCode::OK
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let client = ControlPlaneClient::new(&url, "test").unwrap();
            let steps = vec![json!({"node_id": "a"}), json!({"node_id": "b"})];
            let result = client.record_steps_batch("org", "run", steps).await;
            server.abort();
            assert_eq!(singles.load(Ordering::Relaxed), expected_singles, "{body}");
            if expected_singles == 0 {
                assert!(matches!(
                    result,
                    Err(ControlPlaneError::Rejected(StatusCode::NOT_FOUND))
                ));
            } else {
                result.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn batch_caches_missing_route_and_recovers_from_large_early_404_close() {
        let single_hits = Arc::new(AtomicUsize::new(0));
        let singles = single_hits.clone();
        let router = Router::new().route(
            "/internal/runs/run/steps",
            post(async move || {
                singles.fetch_add(1, Ordering::Relaxed);
                StatusCode::OK
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = ControlPlaneClient::new(&url, "test").unwrap();
        let big = json!({"node_id": "a", "output_json": {"blob": "x".repeat(60_000)}});
        client
            .record_steps_batch("org", "run", vec![big.clone(), json!({"node_id": "b"})])
            .await
            .unwrap();
        assert_eq!(
            client.batch_support.load(Ordering::Acquire),
            BATCH_UNSUPPORTED
        );
        client
            .record_steps_batch("org", "run", vec![big, json!({"node_id": "c"})])
            .await
            .unwrap();
        server.abort();
        assert_eq!(single_hits.load(Ordering::Relaxed), 4);
    }

    #[test]
    fn node_signature_covers_exact_wire_bytes_and_timestamp() {
        crate::init_crypto_provider();
        let body = r#"{"n":"é"}"#.as_bytes();
        let path = "/workflows/start";
        let now = 1_700_000_000;
        let signature = sign_internal_request("test-internal", "post", path, body, now);
        assert_eq!(
            signature,
            "t=1700000000,v1=0a19d400ea4a4ce0cff7819c58db89ddb3d4d904d01ee60ef100135935090bc2"
        );
        let verify = |header: &str, path, body, t| {
            verify_internal_signature("test-internal", "POST", path, body, header, t)
        };
        assert!(verify(
            &format!("v1={},{}", "0".repeat(64), signature),
            path,
            body,
            now - 300
        ));
        assert!(!verify(&signature, path, body, now + 301));
        assert!(!verify(&signature, "/other", body, now));
        assert!(!verify(&signature, path, b"{}", now));
        assert!(!verify(&format!("{signature},t={now}"), path, body, now));
    }

    #[test]
    fn removes_credentials_without_losing_warrant_metadata() {
        crate::init_crypto_provider();
        let mut output = json!({
            "decision":"approved",
            "warrant":{"actionId":"a", "warrantId":"w", "token":"war_v1.mock.sig"},
            "items":[{"api-Key":"value","user_password":"value","refreshToken":"value","allowed":true},
                "war_v1.mock.sig","Bearer invalid","sk_test_1234567890123456"],
        });
        sanitize_output(&mut output);
        assert_eq!(
            output,
            json!({
                "decision":"approved","warrant":{"actionId":"a","warrantId":"w"},
                "items":[{"allowed":true},null,null,null],
            })
        );
    }

    #[tokio::test]
    async fn register_run_maps_reentry_blocked_response_without_id() {
        let router = Router::new().route(
            "/internal/runs/register",
            post(async move || {
                (
                    StatusCode::OK,
                    Json(json!({"ok": true, "skipped": true, "reason": "reentry_blocked"})),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = ControlPlaneClient::new(&url, "test").unwrap();
        let result = client
            .register_run(
                "org",
                "flow",
                "v1",
                "wf",
                "run",
                "evt",
                json!({}),
                None,
                None,
                None,
                None,
            )
            .await;
        server.abort();
        assert!(matches!(result, Err(ControlPlaneError::ReentryBlocked)));
    }

    #[tokio::test]
    async fn poll_cursor_and_batch_sign_requests_and_surface_rejections() {
        use axum::{body::Bytes, http::HeaderMap};

        let secret = "poll-internal-secret";
        let router = Router::new()
            .route(
                "/internal/triggers/poll/org-1/stripe-poll/cursor",
                post(move |headers: HeaderMap, body: Bytes| async move {
                    let sig = headers
                        .get("x-archway-internal-signature")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if verify_internal_org_signature(
                        secret,
                        "org-1",
                        "POST",
                        "/internal/triggers/poll/org-1/stripe-poll/cursor",
                        &body,
                        sig,
                        unix_secs_now(),
                    ) {
                        (
                            StatusCode::OK,
                            r#"{"ok":true,"cursor":"cur_42","revision":3}"#,
                        )
                    } else {
                        (StatusCode::UNAUTHORIZED, "{}")
                    }
                }),
            )
            .route(
                "/internal/triggers/poll/org-1/stripe-poll",
                post(move |headers: HeaderMap, body: Bytes| async move {
                    let sig = headers
                        .get("x-archway-internal-signature")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if verify_internal_org_signature(
                        secret,
                        "org-1",
                        "POST",
                        "/internal/triggers/poll/org-1/stripe-poll",
                        &body,
                        sig,
                        unix_secs_now(),
                    ) {
                        (
                            StatusCode::ACCEPTED,
                            r#"{"ok":true,"started":[{"key":"dp_1"}],"duplicates":[],"cursor":"cur_43","revision":4}"#,
                        )
                    } else {
                        (StatusCode::UNAUTHORIZED, "{}")
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let client = ControlPlaneClient::new(&url, secret).unwrap();
        assert_eq!(
            client
                .get_poll_cursor("org-1", "stripe-poll", "flow-1", "ver-1")
                .await
                .unwrap(),
            PollCursorState {
                cursor: Some("cur_42".into()),
                revision: 3,
            }
        );
        let batch = client
            .submit_poll_batch(
                "org-1",
                "stripe-poll",
                json!({"flowId":"flow-1","flowVersionId":"ver-1","expectedRevision":3,"items":[{"key":"dp_1","payload":{"id":"dp_1"}}],"nextCursor":"cur_43"}),
            )
            .await
            .unwrap();
        assert_eq!(batch["cursor"], "cur_43");
        assert!(matches!(
            client
                .get_poll_cursor("../bad", "stripe-poll", "flow-1", "ver-1")
                .await,
            Err(ControlPlaneError::InvalidRequest)
        ));
        assert_ne!(
            derive_org_internal_key(secret, "org-1"),
            derive_org_internal_key(secret, "org-2")
        );
        server.abort();
    }
}
