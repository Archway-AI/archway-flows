use std::collections::BTreeMap;

use flows_http::{HeaderValueSpec, HttpError, HttpRequest, SideEffects};
use flows_kernel::{
    filter::{evaluate_filter, parse_filter},
    validate::{is_forbidden_poll_header, secrets, valid_schema_hash},
};
use http::Method;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use temporalio_sdk::activities::ActivityError;

use super::{FlowActivities, connect_error, failure, failure_with_message, http_connector_key};
use crate::control_plane::{ControlPlaneError, sanitize_output};

const DEFAULT_MAX_ITEMS: usize = 50;
const MAX_ALLOWED_ITEMS: usize = 100;
const MAX_PAGE_ITEMS: usize = 500;
const MAX_BATCH_BYTES: usize = 512 * 1024;
const MAX_CURSOR_LEN: usize = 4096;

#[derive(Clone, Serialize, Deserialize)]
pub struct PollTickInput {
    pub org_id: String,
    pub flow_id: String,
    pub flow_slug: String,
    pub flow_version_id: String,
    pub connect_profile_slug: String,
    pub trigger: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PollTickOutput {
    pub items_fetched: usize,
    pub items_matched: usize,
    #[serde(default)]
    pub items_skipped: usize,
    pub started: usize,
    pub duplicates: usize,
    pub next_cursor: Option<String>,
}

fn valid_ident_segment(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && !matches!(s, "__proto__" | "prototype" | "constructor")
        && (s.as_bytes()[0].is_ascii_alphabetic() || s.as_bytes()[0] == b'_')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn safe_dot_path(s: &str) -> bool {
    if s.is_empty() || s.len() > 256 {
        return false;
    }
    let parts: Vec<&str> = s.split('.').collect();
    (1..=8).contains(&parts.len()) && parts.into_iter().all(valid_ident_segment)
}

fn extract_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    if path == "$" {
        return Some(value);
    }
    let mut current = value;
    for seg in path.split('.') {
        if !valid_ident_segment(seg) {
            return None;
        }
        current = current.as_object()?.get(seg)?;
    }
    Some(current)
}

fn scalar_string(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extract_candidate_cursor(
    raw_response: &Value,
    cursor_path: Option<&str>,
) -> Result<Option<String>, ActivityError> {
    let Some(cp) = cursor_path else {
        return Ok(None);
    };
    match extract_path(raw_response, cp) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let cur = scalar_string(v)
                .filter(|s| s.len() <= MAX_CURSOR_LEN)
                .ok_or_else(|| failure("POLL_INVALID_RESPONSE", true))?;
            Ok(Some(cur))
        }
    }
}

fn normalize_dedupe_key(raw: &str) -> String {
    if (1..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
    {
        raw.to_owned()
    } else {
        format!("sha256:{}", hex::encode(Sha256::digest(raw.as_bytes())))
    }
}

fn contains_runtime_template(value: &Value, depth: usize) -> bool {
    if depth > 64 {
        return true;
    }
    match value {
        Value::Object(map) => {
            map.contains_key("$expr")
                || map.contains_key("$secretRef")
                || map
                    .values()
                    .any(|child| contains_runtime_template(child, depth + 1))
        }
        Value::Array(items) => items
            .iter()
            .any(|item| contains_runtime_template(item, depth + 1)),
        _ => false,
    }
}

fn map_control_plane_error(
    err: ControlPlaneError,
    code_rejected: &'static str,
    code_retry: &'static str,
) -> ActivityError {
    match err {
        ControlPlaneError::InvalidRequest => failure(code_rejected, true),
        ControlPlaneError::Rejected(StatusCode::CONFLICT) => {
            failure("POLL_VERSION_OR_CURSOR_CONFLICT", true)
        }
        ControlPlaneError::Rejected(
            StatusCode::BAD_REQUEST
            | StatusCode::UNAUTHORIZED
            | StatusCode::FORBIDDEN
            | StatusCode::NOT_FOUND
            | StatusCode::UNPROCESSABLE_ENTITY,
        ) => failure(code_rejected, true),
        ControlPlaneError::Rejected(_)
        | ControlPlaneError::Transport
        | ControlPlaneError::ReentryBlocked => failure(code_retry, false),
    }
}

fn map_http_error(error: HttpError) -> ActivityError {
    if error == HttpError::ConnectSecretBrokerUnsupported {
        return failure_with_message(error.code(), error.to_string(), true);
    }
    let permanent = !matches!(
        error,
        HttpError::Timeout
            | HttpError::DnsResolutionFailed
            | HttpError::RequestFailed
            | HttpError::SecretResolutionUnavailable
    );
    failure(error.code(), permanent)
}

fn partition_batches(
    items: Vec<Value>,
    max_items: usize,
    max_bytes: usize,
    envelope_bytes: usize,
    final_cursor_extra_bytes: usize,
) -> Result<Vec<Vec<Value>>, ActivityError> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut current_bytes = envelope_bytes;
    let total = items.len();
    for (idx, item) in items.into_iter().enumerate() {
        let item_bytes = serde_json::to_vec(&item)
            .map_err(|_| failure("POLL_INVALID_RESPONSE", true))?
            .len();
        let is_last_item = idx + 1 == total;
        let required_single = envelope_bytes
            + item_bytes
            + if is_last_item {
                final_cursor_extra_bytes
            } else {
                0
            };
        if required_single > max_bytes {
            return Err(failure("POLL_ITEM_TOO_LARGE", true));
        }
        let added = if current.is_empty() {
            item_bytes
        } else {
            item_bytes + 1
        };
        let projected_total = current_bytes
            + added
            + if is_last_item {
                final_cursor_extra_bytes
            } else {
                0
            };
        if !current.is_empty() && (current.len() >= max_items || projected_total > max_bytes) {
            batches.push(current);
            current = Vec::new();
            current_bytes = envelope_bytes;
        }
        current_bytes += if current.is_empty() {
            item_bytes
        } else {
            item_bytes + 1
        };
        current.push(item);
    }
    if !current.is_empty() {
        batches.push(current);
    }
    Ok(batches)
}

impl FlowActivities {
    pub(super) async fn run_poll_tick(
        &self,
        input: PollTickInput,
    ) -> Result<PollTickOutput, ActivityError> {
        if input.org_id.trim().is_empty()
            || input.flow_id.trim().is_empty()
            || input.flow_slug.trim().is_empty()
            || input.flow_version_id.trim().is_empty()
            || input.connect_profile_slug.trim().is_empty()
        {
            return Err(failure("POLL_INVALID_CONFIG", true));
        }
        let Some(trigger) = input.trigger.as_object() else {
            return Err(failure("POLL_INVALID_CONFIG", true));
        };
        if trigger.get("type").and_then(Value::as_str) != Some("poll") {
            return Err(failure("POLL_INVALID_CONFIG", true));
        }
        let items_path = trigger
            .get("itemsPath")
            .and_then(Value::as_str)
            .filter(|p| *p == "$" || safe_dot_path(p))
            .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
        let dedupe_key_path = trigger
            .get("dedupeKeyPath")
            .and_then(Value::as_str)
            .filter(|p| safe_dot_path(p))
            .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
        let cursor_path = match trigger.get("cursorPath") {
            None | Some(Value::Null) => None,
            Some(v) => Some(
                v.as_str()
                    .filter(|p| safe_dot_path(p))
                    .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?,
            ),
        };
        let max_items = match trigger.get("maxItemsPerPoll") {
            None | Some(Value::Null) => DEFAULT_MAX_ITEMS,
            Some(v) => {
                let n = v
                    .as_u64()
                    .filter(|n| (1..=MAX_ALLOWED_ITEMS as u64).contains(n))
                    .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
                n as usize
            }
        };
        let filter = match trigger.get("filter") {
            None | Some(Value::Null) => None,
            Some(raw_filter) => {
                Some(parse_filter(raw_filter).map_err(|_| failure("POLL_INVALID_CONFIG", true))?)
            }
        };
        let source = trigger
            .get("source")
            .and_then(Value::as_object)
            .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;

        let cursor_state = self
            .control_plane
            .get_poll_cursor(
                &input.org_id,
                &input.flow_slug,
                &input.flow_id,
                &input.flow_version_id,
            )
            .await
            .map_err(|err| {
                map_control_plane_error(err, "POLL_CURSOR_REJECTED", "POLL_CURSOR_FAILED")
            })?;

        let raw_response = self
            .fetch_poll_source(
                &input.org_id,
                &input.connect_profile_slug,
                source,
                cursor_state.cursor.as_deref(),
            )
            .await?;

        let raw_items = match extract_path(&raw_response, items_path) {
            Some(Value::Array(items)) => items.clone(),
            None | Some(_) => return Err(failure("POLL_INVALID_RESPONSE", true)),
        };

        if raw_items.len() > MAX_PAGE_ITEMS {
            return Err(failure("POLL_PAGE_TOO_LARGE", true));
        }
        let items_fetched = raw_items.len();

        let candidate_cursor = extract_candidate_cursor(&raw_response, cursor_path)?;

        let mut batch_items = Vec::with_capacity(items_fetched);
        let mut items_skipped = 0usize;
        for item in raw_items {
            if !item.is_object() {
                return Err(failure("POLL_INVALID_RESPONSE", true));
            }
            let raw_key = extract_path(&item, dedupe_key_path)
                .and_then(scalar_string)
                .ok_or_else(|| failure("POLL_MISSING_DEDUPE_KEY", true))?;
            if let Some(ref flt) = filter
                && !evaluate_filter(flt, &item).map_err(|_| failure("POLL_INVALID_CONFIG", true))?
            {
                continue;
            }
            let mut payload = item;
            sanitize_output(&mut payload);
            if secrets::inspect(&payload).is_err() {
                items_skipped += 1;
                continue;
            }
            batch_items.push(json!({
                "key": normalize_dedupe_key(&raw_key),
                "payload": payload,
            }));
        }

        let items_matched = batch_items.len();
        let cursor_changed = candidate_cursor.is_some() && candidate_cursor != cursor_state.cursor;
        if items_matched == 0 && !cursor_changed {
            return Ok(PollTickOutput {
                items_fetched,
                items_matched: 0,
                items_skipped,
                started: 0,
                duplicates: 0,
                next_cursor: cursor_state.cursor,
            });
        }

        let base_envelope_bytes = serde_json::to_vec(&json!({
            "flowId": &input.flow_id,
            "flowVersionId": &input.flow_version_id,
            "expectedRevision": cursor_state.revision,
            "items": [],
        }))
        .map_or(256, |v| v.len());
        let final_cursor_extra_bytes = if let Some(ref next) = candidate_cursor {
            let with_cursor = serde_json::to_vec(&json!({
                "flowId": &input.flow_id,
                "flowVersionId": &input.flow_version_id,
                "expectedRevision": cursor_state.revision,
                "items": [],
                "nextCursor": next,
            }))
            .map_or(base_envelope_bytes + MAX_CURSOR_LEN + 64, |v| v.len());
            with_cursor.saturating_sub(base_envelope_bytes)
        } else {
            0
        };

        let chunks = if batch_items.is_empty() {
            vec![Vec::new()]
        } else {
            partition_batches(
                batch_items,
                max_items,
                MAX_BATCH_BYTES,
                base_envelope_bytes,
                final_cursor_extra_bytes,
            )?
        };

        let mut total_started = 0usize;
        let mut total_duplicates = 0usize;
        let mut final_cursor = cursor_state.cursor.clone();
        let last_idx = chunks.len() - 1;

        for (idx, chunk) in chunks.into_iter().enumerate() {
            let mut req_body = Map::new();
            req_body.insert("flowId".into(), Value::String(input.flow_id.clone()));
            req_body.insert(
                "flowVersionId".into(),
                Value::String(input.flow_version_id.clone()),
            );
            req_body.insert("expectedRevision".into(), json!(cursor_state.revision));
            req_body.insert("items".into(), Value::Array(chunk));
            if idx == last_idx
                && let Some(ref next) = candidate_cursor
            {
                req_body.insert("nextCursor".into(), Value::String(next.clone()));
            }
            let admission = self
                .control_plane
                .submit_poll_batch(&input.org_id, &input.flow_slug, Value::Object(req_body))
                .await
                .map_err(|err| {
                    map_control_plane_error(err, "POLL_ADMISSION_REJECTED", "POLL_ADMISSION_FAILED")
                })?;
            total_started += admission
                .get("started")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            total_duplicates += admission
                .get("duplicates")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if idx == last_idx {
                final_cursor = admission
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| candidate_cursor.clone())
                    .or_else(|| cursor_state.cursor.clone());
            }
        }

        Ok(PollTickOutput {
            items_fetched,
            items_matched,
            items_skipped,
            started: total_started,
            duplicates: total_duplicates,
            next_cursor: final_cursor,
        })
    }

    async fn fetch_poll_source(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        source: &Map<String, Value>,
        cursor: Option<&str>,
    ) -> Result<Value, ActivityError> {
        match source.get("kind").and_then(Value::as_str) {
            Some("connect_tool") => {
                if source
                    .get("sideEffects")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s != "none")
                {
                    return Err(failure("POLL_INVALID_CONFIG", true));
                }
                let tool = source
                    .get("tool")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
                let schema_hash = source
                    .get("schemaHash")
                    .and_then(Value::as_str)
                    .filter(|s| valid_schema_hash(s))
                    .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
                let mut args = match source.get("args") {
                    None | Some(Value::Null) => Map::new(),
                    Some(Value::Object(map)) => {
                        if contains_runtime_template(&Value::Object(map.clone()), 0) {
                            return Err(failure("POLL_INVALID_CONFIG", true));
                        }
                        map.clone()
                    }
                    Some(_) => return Err(failure("POLL_INVALID_CONFIG", true)),
                };
                if let Some(param) = source.get("cursorParam").and_then(Value::as_str) {
                    if !valid_ident_segment(param) || args.contains_key(param) {
                        return Err(failure("POLL_INVALID_CONFIG", true));
                    }
                    if let Some(c) = cursor {
                        args.insert(param.to_owned(), Value::String(c.to_owned()));
                    }
                }
                let _permit = self
                    .acquire_connector(org_id, &format!("connect:{connect_profile_slug}"))
                    .await?;
                self.connect
                    .prepare_poll_read(
                        org_id,
                        connect_profile_slug,
                        tool,
                        schema_hash,
                        Value::Object(args),
                    )
                    .await
                    .map_err(connect_error)?
                    .invoke()
                    .await
                    .map_err(connect_error)
            }
            Some("http_request") => {
                if source
                    .get("method")
                    .and_then(Value::as_str)
                    .is_some_and(|m| m != "GET")
                {
                    return Err(failure("POLL_INVALID_CONFIG", true));
                }
                let raw_url = source
                    .get("url")
                    .and_then(Value::as_str)
                    .filter(|u| !u.is_empty() && u.len() <= 2048)
                    .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
                let mut parsed_url =
                    reqwest::Url::parse(raw_url).map_err(|_| failure("INVALID_URL", true))?;
                if !matches!(parsed_url.scheme(), "http" | "https") {
                    return Err(failure("INVALID_URL", true));
                }
                if let (Some(c), Some(qp)) = (
                    cursor,
                    source.get("cursorQueryParam").and_then(Value::as_str),
                ) {
                    if qp.is_empty()
                        || qp.len() > 64
                        || !qp.bytes().all(|b| {
                            b.is_ascii_alphanumeric()
                                || matches!(b, b'_' | b'.' | b'-' | b'[' | b']')
                        })
                    {
                        return Err(failure("POLL_INVALID_CONFIG", true));
                    }
                    parsed_url.query_pairs_mut().append_pair(qp, c);
                }
                let mut headers = BTreeMap::new();
                if let Some(raw_headers) = source.get("headers") {
                    let map = raw_headers
                        .as_object()
                        .ok_or_else(|| failure("POLL_INVALID_CONFIG", true))?;
                    for (name, val) in map {
                        if is_forbidden_poll_header(name) {
                            return Err(failure("POLL_INVALID_CONFIG", true));
                        }
                        let spec: HeaderValueSpec = serde_json::from_value(val.clone())
                            .map_err(|_| failure("POLL_INVALID_CONFIG", true))?;
                        if headers.insert(name.to_ascii_lowercase(), spec).is_some() {
                            return Err(failure("POLL_INVALID_CONFIG", true));
                        }
                    }
                    secrets::inspect(&json!({"nodes":[{"type":"http_request","headers":headers}]}))
                        .map_err(|_| failure("POLL_INVALID_CONFIG", true))?;
                    for spec in headers.values() {
                        if let HeaderValueSpec::SecretRef { secret_ref, .. } = spec
                            && secret_ref.starts_with("connect:")
                        {
                            let Some((profile, _)) =
                                crate::secrets::parse_connect_secret_ref(secret_ref)
                            else {
                                return Err(failure("POLL_INVALID_CONFIG", true));
                            };
                            if profile != connect_profile_slug {
                                return Err(failure("FORBIDDEN_SECRET_PROFILE", true));
                            }
                        }
                    }
                }
                let url_string = parsed_url.to_string();
                let _permit = self
                    .acquire_connector(org_id, &http_connector_key(&url_string))
                    .await?;
                let mut request = HttpRequest::new(Method::GET, url_string);
                request.headers = headers;
                request.side_effects = Some(SideEffects::None);
                let (response, scrubber) = self
                    .http_client
                    .execute_with_scrubber(org_id, request)
                    .await
                    .map_err(map_http_error)?;
                let code = response.status.as_u16();
                if !(200..300).contains(&code) {
                    let permanent = code < 500 && code != 429;
                    return Err(failure("POLL_SOURCE_HTTP_ERROR", permanent));
                }
                let mut value = serde_json::from_slice::<Value>(&response.body)
                    .map_err(|_| failure("POLL_INVALID_RESPONSE", true))?;
                scrubber.scrub_value(&mut value);
                Ok(value)
            }
            _ => Err(failure("POLL_INVALID_CONFIG", true)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_key_normalization_preserves_safe_keys_and_hashes_unsafe_keys() {
        assert_eq!(normalize_dedupe_key("dp_1001"), "dp_1001");
        assert_eq!(normalize_dedupe_key("ord:2026-01.1"), "ord:2026-01.1");
        let hashed = normalize_dedupe_key("has spaces / weird chars");
        assert!(hashed.starts_with("sha256:"));
        assert_eq!(hashed.len(), 71);
        assert_eq!(hashed, normalize_dedupe_key("has spaces / weird chars"));
        let long_key = "x".repeat(200);
        assert!(normalize_dedupe_key(&long_key).starts_with("sha256:"));
    }

    #[test]
    fn extract_path_supports_root_dot_paths_and_blocks_prototype_segments() {
        let doc = json!({"data": {"items": [{"id": "1"}]}, "cursor": "c1"});
        assert_eq!(extract_path(&doc, "$"), Some(&doc));
        assert_eq!(
            extract_path(&doc, "data.items"),
            Some(&json!([{"id": "1"}]))
        );
        assert_eq!(extract_path(&doc, "cursor"), Some(&json!("c1")));
        assert_eq!(extract_path(&doc, "__proto__.polluted"), None);
    }

    #[test]
    fn poll_cursor_enforces_4096_utf8_byte_limit() {
        let cur_513 = "a".repeat(513);
        assert_eq!(
            extract_candidate_cursor(&json!({"nextCursor": cur_513}), Some("nextCursor")).unwrap(),
            Some(cur_513)
        );

        let cur_4096 = "a".repeat(4096);
        assert_eq!(
            extract_candidate_cursor(&json!({"nextCursor": cur_4096}), Some("nextCursor")).unwrap(),
            Some(cur_4096)
        );

        let cur_4097 = "a".repeat(4097);
        assert!(
            extract_candidate_cursor(&json!({"nextCursor": cur_4097}), Some("nextCursor")).is_err()
        );

        // 2048 2-byte UTF-8 chars == 4096 bytes -> accepted
        let utf8_4096 = "é".repeat(2048);
        assert_eq!(utf8_4096.len(), 4096);
        assert_eq!(
            extract_candidate_cursor(&json!({"nextCursor": utf8_4096}), Some("nextCursor"))
                .unwrap(),
            Some(utf8_4096)
        );

        // 2049 2-byte UTF-8 chars == 4098 bytes (< 4096 chars, > 4096 bytes) -> rejected
        let utf8_4098 = "é".repeat(2049);
        assert_eq!(utf8_4098.chars().count(), 2049);
        assert_eq!(utf8_4098.len(), 4098);
        assert!(
            extract_candidate_cursor(&json!({"nextCursor": utf8_4098}), Some("nextCursor"))
                .is_err()
        );

        // 1025 4-byte emoji == 4100 bytes (< 4096 UTF-16 code units, > 4096 UTF-8 bytes) -> rejected
        let emoji_4100 = "🚀".repeat(1025);
        assert_eq!(emoji_4100.len(), 4100);
        assert!(
            extract_candidate_cursor(&json!({"nextCursor": emoji_4100}), Some("nextCursor"))
                .is_err()
        );
    }

    #[test]
    fn partition_batches_splits_by_both_count_and_byte_budget() {
        let cursor = "c".repeat(MAX_CURSOR_LEN);
        let base_envelope = serde_json::to_vec(&json!({
            "flowId": "flow_1234567890",
            "flowVersionId": "ver_1234567890",
            "expectedRevision": 999999u64,
            "items": [],
        }))
        .unwrap()
        .len();
        let cursor_extra = serde_json::to_vec(&json!({
            "flowId": "flow_1234567890",
            "flowVersionId": "ver_1234567890",
            "expectedRevision": 999999u64,
            "items": [],
            "nextCursor": cursor,
        }))
        .unwrap()
        .len()
            - base_envelope;
        let large_items: Vec<Value> = (0..50)
            .map(|i| json!({"key": format!("k{i}"), "payload": {"note": "a".repeat(22_000)}}))
            .collect();
        let chunks = partition_batches(
            large_items,
            50,
            MAX_BATCH_BYTES,
            base_envelope,
            cursor_extra,
        )
        .unwrap();
        assert!(chunks.len() >= 3);
        assert_eq!(chunks.iter().map(Vec::len).sum::<usize>(), 50);
        let last = chunks.len() - 1;
        for (idx, chunk) in chunks.into_iter().enumerate() {
            let full_req = if idx == last {
                json!({
                    "flowId": "flow_1234567890",
                    "flowVersionId": "ver_1234567890",
                    "expectedRevision": 999999u64,
                    "items": chunk,
                    "nextCursor": cursor,
                })
            } else {
                json!({
                    "flowId": "flow_1234567890",
                    "flowVersionId": "ver_1234567890",
                    "expectedRevision": 999999u64,
                    "items": chunk,
                })
            };
            let bytes = serde_json::to_vec(&full_req).unwrap().len();
            assert!(bytes <= MAX_BATCH_BYTES, "envelope exceeded cap: {bytes}");
        }
    }

    #[tokio::test]
    async fn poll_http_source_scrubs_echoed_opaque_resolved_credentials() {
        use std::{net::SocketAddr, sync::Arc};

        use async_trait::async_trait;
        use axum::{Json, Router, http::HeaderMap, routing::get};
        use flows_http::{
            DnsResolver, HttpClient, HttpClientConfig, SecretResolver, SecretValue, SsrfPolicy,
        };
        use tokio::net::TcpListener;

        use crate::{
            activities::WorkerServices,
            connect::{ConnectClient, ConnectEndpoint, ConnectEndpointResolver},
            control_plane::ControlPlaneClient,
            ledger::ActionLedgerClient,
        };

        const OPAQUE: &str = "opaque-poll-secret-55443322";

        struct FixedDns(SocketAddr);
        #[async_trait]
        impl DnsResolver for FixedDns {
            async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
                Ok(vec![self.0])
            }
        }

        struct PollSecret;
        #[async_trait]
        impl SecretResolver for PollSecret {
            async fn resolve_for_host(
                &self,
                _org_id: &str,
                _secret_ref: &str,
                _target_host: &str,
            ) -> Result<SecretValue, HttpError> {
                Ok(SecretValue::new(OPAQUE))
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let app = Router::new().route(
            "/items",
            get(|headers: HeaderMap| async move {
                let received = headers
                    .get("x-poll-key")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                Json(json!({
                    "items": [{ "id": "it_1", "echo": received }],
                    "nextCursor": "c_2"
                }))
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let cfg = HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        };
        let services = WorkerServices {
            http_client: HttpClient::new(cfg)
                .unwrap()
                .with_dns_resolver(Arc::new(FixedDns(addr)))
                .with_secret_resolver(Arc::new(PollSecret)),
            ..WorkerServices::default()
        };
        let connect = ConnectClient::with_shared_resolver(Arc::new(
            ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
                url: "http://127.0.0.1:1".into(),
                bearer: "dev".into(),
            }),
        ));
        let activities = FlowActivities::new(
            &services,
            connect,
            ActionLedgerClient::new("http://127.0.0.1:1", "dev").unwrap(),
            ControlPlaneClient::new("http://127.0.0.1:1", "dev").unwrap(),
        );
        let source_val = json!({
            "kind": "http_request",
            "method": "GET",
            "url": format!("http://source.test:{port}/items"),
            "headers": {
                "x-poll-key": { "$secretRef": "connect:primary/poll.key" }
            }
        });
        let value = activities
            .fetch_poll_source("org_1", "primary", source_val.as_object().unwrap(), None)
            .await
            .unwrap();
        let serialized = serde_json::to_string(&value).unwrap();
        assert!(!serialized.contains(OPAQUE));
        assert_eq!(value["items"][0]["id"], "it_1");
        assert_eq!(value["items"][0]["echo"], Value::Null);
        assert_eq!(value["nextCursor"], "c_2");
        server.abort();
    }
}
