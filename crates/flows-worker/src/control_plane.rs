use std::{
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};

use flows_kernel::canonical::MAX_SAFE_INTEGER;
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

// Mirror packages/config/src/secret-scanner.ts and remove expression and secret reference objects.
static SECRETS: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"war_v1\.",
        r"(?:sk|pk|rk|aw|al)_(?:live|test)_[A-Za-z0-9_-]{16,}",
        r"sk-(?:proj-|svcacct-|ant-api\d*-)?[A-Za-z0-9_-]{20,}",
        r"(?:arch_sk_|shp(?:at|ca|ss)_|ctk_)[A-Za-z0-9_-]{16,}",
        r"klaviyo_(?:(?:sk|pk|live|test)_[A-Za-z0-9]{16,}|[A-Za-z0-9]{24,})",
        r"whsec_[A-Za-z0-9+/=_-]{16,}",
        r"(?:mcp_|gh[pousr]_)[A-Za-z0-9]{20,}",
        r"xox[baprs]-[A-Za-z0-9-]{16,}",
        r"https://hooks\.slack\.com/services/",
        r"github_pat_[A-Za-z0-9_]{22,}",
        r"(?:AKIA|ASIA)[A-Z0-9]{16}",
        r"AIza[0-9A-Za-z_-]{35}",
        r"eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}",
        r"(?i)(?:https?|postgres(?:ql)?)://[^/\s:@?#]+:[^/\s@?#]+@",
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY",
        r"(?i)\b(?:Bearer|Basic)\s+\S+",
    ])
    .expect("valid scanner expressions")
});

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
        || SECRETS.is_match(key)
}

pub fn sanitize_output(value: &mut Value) {
    match value {
        Value::String(s) if SECRETS.is_match(s) => *value = Value::Null,
        Value::Object(map) => {
            map.retain(|key, _| !sensitive(key));
            map.values_mut().for_each(sanitize_output);
        }
        Value::Array(items) => items.iter_mut().for_each(sanitize_output),
        _ => {}
    }
}

#[derive(Debug, Error)]
pub enum ControlPlaneError {
    #[error("invalid step request")]
    InvalidRequest,
    #[error("step request failed")]
    Transport,
    #[error("control plane HTTP {0}")]
    Rejected(StatusCode),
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

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::post};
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
        // Second call bypasses /steps/batch completely.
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
}
