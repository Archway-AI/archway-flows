use std::{collections::VecDeque, sync::Mutex};

use axum::{
    Json, Router,
    routing::{get, post},
};
use tokio::{net::TcpListener, task::JoinHandle};

use super::*;
use crate::{connect::tests::MockConnect, ledger::conformance_vectors};

fn governed() -> GovernedCall {
    let valid = &conformance_vectors()["warrants"]["valid"];
    let mut warrant = valid["claims"].clone();
    warrant["token"] = valid["expectedToken"].clone();
    GovernedCall {
        warrant: serde_json::from_value(warrant).unwrap(),
        call: ToolCall {
            org_id: "org_01".into(),
            connect_profile_slug: "primary".into(),
            tool: "echo".into(),
            schema_hash: MockConnect::pin(),
            args: json!({"order":42}),
            idempotency_key: None,
        },
    }
}

pub(super) struct MockLedger {
    url: String,
    pub(super) client: ActionLedgerClient,
    pub(super) completions: Arc<Mutex<Vec<Value>>>,
    server: JoinHandle<()>,
}

impl Drop for MockLedger {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl MockLedger {
    pub(super) async fn start(
        verified_org: &str,
        statuses: &[StatusCode],
        sealed_status: &str,
    ) -> Self {
        let vectors = conformance_vectors();
        let mut verified = vectors["warrants"]["valid"]["claims"].clone();
        verified["orgId"] = json!(verified_org);
        verified["ok"] = json!(true);
        let mut receipt = vectors["receiptChains"]["valid"]["receipts"][2].clone();
        receipt["verb"] = json!(format!("action.{sealed_status}"));
        let action = json!({
            "id": receipt["actionId"], "status":sealed_status, "orgId": receipt["orgId"],
            "action":"gorgias.note.add", "payloadSha256":receipt["payloadSha256"], "approvalUrl":""
        });
        let completed = json!({"action":action,"receipt":receipt});
        let detail = json!({"action":action,"receipts":[receipt]});
        let completions = Arc::new(Mutex::new(Vec::new()));
        let log = completions.clone();
        let responses = Arc::new(Mutex::new(VecDeque::from(statuses.to_vec())));
        let router = Router::new()
            .route("/v1/warrants/verify", post(async move || Json(verified)))
            .route(
                "/v1/actions/{id}/complete",
                post(async move |Json(body): Json<Value>| {
                    log.lock().unwrap().push(body);
                    let status = responses
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or(StatusCode::OK);
                    (status, Json(completed))
                }),
            )
            .route("/v1/actions/{id}", get(async move || Json(detail)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let client = ActionLedgerClient::new(&url, "test").unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            url,
            client,
            completions,
            server,
        }
    }
}

fn assert_error<T>(result: Result<T, ActivityError>, code: &str, permanent: bool) {
    let Err(ActivityError::Application(error)) = result else {
        panic!("expected {code}");
    };
    assert_eq!(error.type_name(), Some(code));
    assert_eq!(error.is_non_retryable(), permanent);
}

#[tokio::test]
async fn mismatched_org_in_warrant_claims_or_verification_never_reaches_connect() {
    let server = MockConnect::start("org_01", "primary", "dev").await;
    let connect = ConnectClient::new(&server.endpoint.url, &server.endpoint.bearer);
    let ledger = MockLedger::start("other", &[], "approved").await;
    let mut bad_warrant = governed();
    bad_warrant.warrant.org_id = "other".into();
    let mut bad_claims = governed();
    bad_claims.warrant.org_id = "other".into();
    bad_claims.call.org_id = "other".into();
    for input in [bad_warrant, bad_claims, governed()] {
        assert_error(
            execute_governed_tool(&ledger.client, &connect, input).await,
            "WARRANT_ORG_MISMATCH",
            true,
        );
    }
    assert_eq!(server.requests(), 0);
    assert!(ledger.completions.lock().unwrap().is_empty());
}

#[tokio::test]
async fn transient_complete_and_lost_response_keep_output_without_reinvoking() {
    for retry in [StatusCode::OK, StatusCode::CONFLICT] {
        let server = MockConnect::start("org_01", "primary", "dev").await;
        let connect = ConnectClient::new(&server.endpoint.url, &server.endpoint.bearer);
        let ledger = MockLedger::start(
            "org_01",
            &[StatusCode::SERVICE_UNAVAILABLE, retry],
            "succeeded",
        )
        .await;
        let result = execute_governed_tool(&ledger.client, &connect, governed())
            .await
            .unwrap();
        assert_eq!(result.output, json!({"order":42}));
        assert_eq!(
            result.receipt_id,
            conformance_vectors()["receiptChains"]["valid"]["receipts"][2]["id"]
        );
        assert_eq!(server.count(), 1);
        let attempts = ledger.completions.lock().unwrap();
        assert_eq!(attempts.len(), 2);
        assert!(attempts.iter().all(|body| body["outcome"] == "succeeded"));
    }
}

#[tokio::test]
async fn discovery_transport_error_seals_failed() {
    let ledger = MockLedger::start("org_01", &[], "failed").await;
    let connect = ConnectClient::new(&ledger.url, "dev");
    assert_error(
        execute_governed_tool(&ledger.client, &connect, governed()).await,
        "CONNECT_TRANSPORT",
        true,
    );
    let attempts = ledger.completions.lock().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0]["outcome"], "failed");
    assert_eq!(attempts[0]["errorCode"], "CONNECT_TRANSPORT");
}

#[test]
fn receipt_status_distinguishes_ambiguous_writes_from_pre_send_failures() {
    for (status, expected) in [
        ("failed", "CONNECT_TRANSPORT"),
        ("outcome_unknown", "GOVERNED_OUTCOME_UNKNOWN"),
    ] {
        let sealed = CompleteActionResult {
            status: status.into(),
            action_id: "action".into(),
            receipt_id: "receipt".into(),
        };
        assert_eq!(sealed.error_code("CONNECT_TRANSPORT"), expected);
    }
}

#[tokio::test]
async fn complete_action_reconciles_only_matching_terminal_actions() {
    let compensation = || CompleteAction::new(governed().warrant, "unknown", None);
    let input = compensation();
    for status in ["succeeded", "failed", "outcome_unknown"] {
        let ledger = MockLedger::start("org_01", &[StatusCode::CONFLICT], status).await;
        let result = input.compensate(&ledger.client).await.unwrap();
        assert_eq!(result.status, status);
        assert_eq!(result.action_id, input.action_id);
        assert_eq!(
            result.receipt_id,
            conformance_vectors()["receiptChains"]["valid"]["receipts"][2]["id"]
        );
    }
    let pending = MockLedger::start("org_01", &[StatusCode::CONFLICT], "approved").await;
    assert!(input.compensate(&pending.client).await.is_err());

    let ledger = MockLedger::start("org_01", &[StatusCode::CONFLICT; 4], "succeeded").await;
    assert!(
        input
            .attempt(&ledger.client, CompletionAttempt::Retry)
            .await
            .is_err()
    );
    for mismatch in [
        CompleteAction {
            action_id: "mismatch".into(),
            ..compensation()
        },
        CompleteAction {
            org_id: "mismatch".into(),
            ..compensation()
        },
        CompleteAction {
            payload_sha256: "mismatch".into(),
            ..compensation()
        },
    ] {
        assert_error(
            mismatch.compensate(&ledger.client).await,
            "LEDGER_ERROR",
            true,
        );
    }
}

#[tokio::test]
async fn compensation_retries_only_transient_errors() {
    let input = CompleteAction::new(governed().warrant, "unknown", None);
    let ledger = MockLedger::start(
        "org_01",
        &[
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::BAD_GATEWAY,
            StatusCode::FORBIDDEN,
        ],
        "approved",
    )
    .await;
    for permanent in [false, false, true] {
        assert_error(
            input.compensate(&ledger.client).await,
            "LEDGER_ERROR",
            permanent,
        );
    }
}

#[tokio::test]
async fn nested_blob_references_are_checked_at_every_hop() {
    let blobs = InMemoryBlobStore::new();
    let leaf = externalize_if_large(&blobs, "org", json!({"id":7}), 0)
        .await
        .unwrap();
    let nested = externalize_if_large(&blobs, "org", json!([leaf]), 0)
        .await
        .unwrap();
    let data = hydrate(&blobs, "org", json!({"rows":nested}))
        .await
        .unwrap();
    assert_eq!(data, json!({"rows":[{"id":7}]}));

    let mut altered = leaf.clone();
    altered["$blobRef"]["bytes"] = json!(42);
    let wrapper = externalize_if_large(&blobs, "other", json!({"nested":leaf}), 0)
        .await
        .unwrap();
    for (input, org, code) in [
        (json!([altered]), "org", "INTEGRITY_MISMATCH"),
        (wrapper, "other", "CROSS_ORG_ACCESS"),
        (
            json!({"bad":[{"$blobRef":null}]}),
            "org",
            "INVALID_BLOB_REF",
        ),
    ] {
        assert_error(
            hydrate(&blobs, org, input).await.map_err(data_error),
            code,
            true,
        );
    }
}

#[tokio::test]
async fn scoped_dedupe_uses_the_original_loop_index_after_local_duplicates() {
    let blobs = InMemoryBlobStore::new();
    let store = InMemoryDedupeStore::new();
    let operation = |input| ShapeOperation::Dedupe {
        input,
        key_expr: "coalesce(loop.item.id, loop.index)".into(),
        base_ctx: None,
        scope_key: Some("batch".into()),
        ttl_sec: 86400,
    };
    let original = operation(json!([{"id":1},{"id":1},{}]));
    assert_eq!(
        original.execute("org", &blobs, &store).await.unwrap(),
        json!([{"id":1},{}])
    );
    for (org, expected) in [("org", json!([])), ("other", json!([{"id":2}]))] {
        let next = operation(json!([{"id":2}]));
        assert_eq!(next.execute(org, &blobs, &store).await.unwrap(), expected);
    }
}

#[tokio::test]
async fn large_blob_can_be_projected_without_returning_the_dataset() {
    let store = InMemoryBlobStore::new();
    let dedupe = InMemoryDedupeStore::new();
    let dataset = json!({"rows":[{"id":1,"payload":"x".repeat(1_100_000)},{"id":2}]});
    let source = externalize_if_large(&store, "org", dataset, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)
        .await
        .unwrap();
    let mut input = source;
    for spec in [
        json!({"kind":"split_out","spec":{"path":"rows"}}),
        json!({"kind":"sort","keys":[{"field":"id","direction":"desc"}]}),
        json!({"kind":"limit","offset":0,"limit":1}),
    ] {
        assert!(input["$blobRef"]["bytes"].as_u64().unwrap() > 1_048_576);
        assert!(serde_json::to_vec(&input).unwrap().len() < 256);
        let mut request = spec;
        request["input"] = input;
        let op: ShapeOperation = serde_json::from_value(request).unwrap();
        let output = op.execute("org", &store, &dedupe).await.unwrap();
        input = externalize_if_large(&store, "org", output, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)
            .await
            .unwrap();
    }
    assert_eq!(input, json!([{"id":2}]));
}

#[tokio::test]
async fn externalization_cannot_be_disabled_by_an_oversized_threshold() {
    let store = InMemoryBlobStore::new();
    for threshold_bytes in [Some(usize::MAX), None, Some(1)] {
        let value = json!("x".repeat(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES - 1));
        let output = ExternalizeRequest::Value(ExternalizeInput {
            org_id: "org".into(),
            value: value.clone(),
            threshold_bytes,
        })
        .execute(&store, usize::MAX)
        .await
        .unwrap();
        assert!(output.get("$blobRef").is_some());
        assert_eq!(hydrate_if_ref(&store, "org", output).await.unwrap(), value);
    }
}

#[test]
fn http_rate_limit_key_ignores_path_and_query() {
    assert_eq!(
        http_connector_key("https://Shop.Example:443/orders?id=1"),
        "http:shop.example"
    );
    assert_eq!(
        http_connector_key("https://shop.example/other"),
        "http:shop.example"
    );
    assert_eq!(http_connector_key("not a URL"), "http:unknown");
}

#[tokio::test]
async fn sandbox_activity_round_trips_blobs_and_marks_guest_errors_permanent() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use flows_sandbox::{SandboxLimits, TransformSpec, compile_transform_to_wasm};

    let services = WorkerServices::default();
    let activities = FlowActivities::new(
        &services,
        ConnectClient::new("", ""),
        ActionLedgerClient::new("", "").unwrap(),
        ControlPlaneClient::new("", "").unwrap(),
    );
    let payload = json!({"order":"a".repeat(70_000)});
    let blob = activities
        .externalize("org", payload.clone())
        .await
        .unwrap();
    let request = |wasm_base64, transform_spec| SandboxRunInput {
        org_id: "org".to_owned(),
        input: blob.clone(),
        wasm_base64,
        transform_spec,
        limits: SandboxLimits::default(),
    };
    let wrap = TransformSpec::Wrap {
        key: "draft".to_owned(),
    };
    let wasm = STANDARD.encode(compile_transform_to_wasm(&wrap).unwrap());
    for input in [request(None, Some(wrap)), request(Some(wasm), None)] {
        let output = activities.run_sandbox(input).await.unwrap();
        assert!(output.get("$blobRef").is_some());
        let hydrated = hydrate_if_ref(&*services.blob_store, "org", output)
            .await
            .unwrap();
        assert_eq!(hydrated, json!({"draft":payload}));
    }
    assert_error(
        activities
            .run_sandbox(request(Some("!".into()), None))
            .await,
        "SANDBOX_COMPILATION_FAILED",
        true,
    );
    let max_encoded = 4 * flows_sandbox::HARD_MAX_MODULE_BYTES.div_ceil(3);
    assert_error(
        activities
            .run_sandbox(request(Some("!".repeat(max_encoded + 1)), None))
            .await,
        "SANDBOX_MODULE_TOO_LARGE",
        true,
    );
    let mut zero = request(None, Some(TransformSpec::Identity));
    zero.limits.max_fuel = 0;
    assert_error(
        activities.run_sandbox(zero).await,
        "SANDBOX_INVALID_LIMITS",
        true,
    );
    let secret = TransformSpec::Wrap {
        key: "$secretRef".into(),
    };
    assert_error(
        activities.run_sandbox(request(None, Some(secret))).await,
        "SANDBOX_OUTPUT_SECRET_DETECTED",
        true,
    );
}

#[tokio::test]
async fn sandbox_holds_tenant_permit_during_execution_and_releases_it_afterwards() {
    use flows_sandbox::{SandboxLimits, TransformSpec};

    let services = WorkerServices {
        tenant_limiter: TenantConcurrencyLimiter::new(1, 2),
        tenant_acquire_timeout: Duration::ZERO,
        ..WorkerServices::default()
    };
    let activities = FlowActivities::new(
        &services,
        ConnectClient::new("", ""),
        ActionLedgerClient::new("", "").unwrap(),
        ControlPlaneClient::new("", "").unwrap(),
    );
    let run = |org: &str| {
        activities.run_sandbox(SandboxRunInput {
            org_id: org.into(),
            wasm_base64: None,
            transform_spec: Some(TransformSpec::Identity),
            input: json!(42),
            limits: SandboxLimits::default(),
        })
    };
    let mut first = Box::pin(run("busy"));
    assert!(futures::poll!(&mut first).is_pending());
    assert_error(run("busy").await, "TENANT_CONCURRENCY_LIMITED", false);
    assert_eq!(run("other").await.unwrap(), json!(42));
    assert_eq!(first.await.unwrap(), json!(42));
    assert_eq!(run("busy").await.unwrap(), json!(42));
}
