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
            read_only: false,
            enforce_classification: None,
            flow_slug: None,
            run_id: None,
            step_id: None,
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
        Self::serve(router, completions).await
    }

    async fn serve(router: Router, completions: Arc<Mutex<Vec<Value>>>) -> Self {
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

#[test]
fn approval_link_is_preserved_while_the_warrant_is_replaced_by_a_digest() {
    let warrant = governed().warrant;
    let url = "https://review.example/actions/sk_test_1234567890123456";
    let action = ActionSnapshot {
        id: warrant.action_id,
        org_id: warrant.org_id,
        action: "gorgias.note.add".into(),
        status: "approved".into(),
        payload_sha256: warrant.payload_sha256,
        approval_url: url.into(),
    };
    let state = ActionState::from_snapshot(action, Some(warrant.token.clone()), None).unwrap();
    assert_eq!(state.approval_url, url);
    assert!(
        !serde_json::to_string(&state)
            .unwrap()
            .contains(&warrant.token)
    );
    assert!(
        state.warrant.unwrap()["sha256"]
            .as_str()
            .unwrap()
            .starts_with("sha256:")
    );
}

#[tokio::test]
async fn seal_recovers_a_lost_reply_only_for_the_expected_terminal_outcome() {
    for status in ["succeeded", "failed"] {
        let mut action = CompleteAction::new(governed().warrant, "succeeded", None);
        let token = std::mem::take(&mut action.warrant_token);
        action.warrant_token = crate::ledger::warrant_reference(json!(token))["sha256"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut receipt = conformance_vectors()["receiptChains"]["valid"]["receipts"][2].clone();
        receipt["verb"] = json!(format!("action.{status}"));
        let snapshot = json!({
            "id": action.action_id, "orgId": action.org_id, "action": "gorgias.note.add",
            "payloadSha256": action.payload_sha256, "approvalUrl": "", "status": status
        });
        let mut approved = json!({"action":snapshot, "warrant":token, "receipts":[]});
        approved["action"]["status"] = json!("approved");
        let sealed = json!({"action":snapshot, "receipts":[receipt]});
        let log = Arc::new(Mutex::new(Vec::new()));
        let writes = log.clone();
        let reads = log.clone();
        let router = Router::new()
            .route(
                "/v1/actions/{id}",
                get(async move || {
                    Json(if reads.lock().unwrap().is_empty() {
                        approved
                    } else {
                        sealed
                    })
                }),
            )
            .route(
                "/v1/actions/{id}/complete",
                post(async move |Json(body): Json<Value>| {
                    writes.lock().unwrap().push(body);
                    axum::body::Body::from_stream(futures::stream::once(async {
                        Err::<bytes::Bytes, _>(std::io::Error::from(
                            std::io::ErrorKind::ConnectionReset,
                        ))
                    }))
                }),
            );
        let ledger = MockLedger::serve(router, log).await;
        let result = action.seal(&ledger.client, &[0]).await;
        assert_eq!(
            *ledger.completions.lock().unwrap(),
            [json!({"warrant":token,"outcome":"succeeded"})]
        );
        if status == "succeeded" {
            let result = result.unwrap();
            assert_eq!(result.status, status);
            assert_eq!(result.receipt_id, receipt["id"]);
        } else {
            assert!(matches!(result, Err(LedgerError::Response)));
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
        original
            .execute("org", &blobs, &store, "owner-1")
            .await
            .unwrap(),
        json!([{"id":1},{}])
    );
    let retried = operation(json!([{"id":1},{"id":1},{}]));
    assert_eq!(
        retried
            .execute("org", &blobs, &store, "owner-1")
            .await
            .unwrap(),
        json!([{"id":1},{}])
    );
    for (org, expected) in [("org", json!([])), ("other", json!([{"id":2}]))] {
        let next = operation(json!([{"id":2}]));
        assert_eq!(
            next.execute(org, &blobs, &store, "owner-2").await.unwrap(),
            expected
        );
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
        let output = op
            .execute("org", &store, &dedupe, "owner-proj")
            .await
            .unwrap();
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
        js_source: None,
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
    use base64::{Engine, engine::general_purpose::STANDARD};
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
    let slow_echo_wasm = STANDARD.encode(
        wat::parse_str(
            r#"(module
                (memory (export "memory") 1)
                (func (export "alloc") (param i32) (result i32) i32.const 0)
                (func (export "run") (param i32 i32) (result i64)
                    (local $i i32)
                    (loop $spin
                        (local.set $i (i32.add (local.get $i) (i32.const 1)))
                        (br_if $spin (i32.lt_u (local.get $i) (i32.const 150000)))
                    )
                    (i64.extend_i32_u (local.get 1))
                )
            )"#,
        )
        .unwrap(),
    );
    let run_fast = |org: &str| {
        activities.run_sandbox(SandboxRunInput {
            org_id: org.into(),
            wasm_base64: None,
            transform_spec: Some(TransformSpec::Identity),
            js_source: None,
            input: json!(42),
            limits: SandboxLimits::default(),
        })
    };
    let mut first = Box::pin(activities.run_sandbox(SandboxRunInput {
        org_id: "busy".into(),
        wasm_base64: Some(slow_echo_wasm),
        transform_spec: None,
        js_source: None,
        input: json!(42),
        limits: SandboxLimits {
            max_fuel: 5_000_000,
            timeout_ms: 4_000,
            ..SandboxLimits::default()
        },
    }));
    assert!(futures::poll!(&mut first).is_pending());
    assert_error(run_fast("busy").await, "TENANT_CONCURRENCY_LIMITED", false);
    assert_eq!(run_fast("other").await.unwrap(), json!(42));
    assert_eq!(first.await.unwrap(), json!(42));
    assert_eq!(run_fast("busy").await.unwrap(), json!(42));
}

#[tokio::test]
async fn propose_action_idempotency_key_scopes_custom_keys_and_preserves_legacy() {
    use axum::http::HeaderMap;

    let captured_keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let keys_srv = Arc::clone(&captured_keys);
    let receipt = conformance_vectors()["receiptChains"]["valid"]["receipts"][0].clone();
    let router = Router::new().route(
        "/v1/actions",
        post(move |headers: HeaderMap, Json(spec): Json<Value>| {
            let keys_srv = Arc::clone(&keys_srv);
            let receipt = receipt.clone();
            async move {
                let header_key = headers
                    .get("idempotency-key")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                keys_srv.lock().unwrap().push(header_key);
                let digest = canonical_digest(
                    "action_ledger.action_payload.v1",
                    &json!({
                        "action": spec["action"],
                        "target": spec["target"],
                        "input": spec["input"],
                        "amountCents": spec["amountCents"],
                        "currency": spec["currency"],
                    }),
                )
                .unwrap();
                let org_id = spec["input"]["org_for_test"]
                    .as_str()
                    .unwrap_or("org_01")
                    .to_owned();
                Json(json!({
                    "action": {
                        "id": "act_custom_1",
                        "orgId": org_id,
                        "action": spec["action"],
                        "payloadSha256": digest,
                        "status": "pending_approval",
                        "approvalUrl": "https://review.example/act_custom_1"
                    },
                    "warrant": null,
                    "receipt": receipt,
                    "replayed": false
                }))
            }
        }),
    );
    let ledger = MockLedger::serve(router, Arc::new(Mutex::new(Vec::new()))).await;
    let services = WorkerServices::default();
    let activities = FlowActivities::new(
        &services,
        ConnectClient::new("http://127.0.0.1:1", "tok"),
        ledger.client.clone(),
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );

    let make_spec = |org_id: &str| {
        json!({
            "action": "subscriptions.apply.retention.offer.if.unchanged",
            "target": "contract_456",
            "input": {"org_for_test": org_id},
            "amountCents": 1440,
            "currency": "USD"
        })
    };
    let make_legacy = |org_id: &str, node_id: &str| Proposal {
        org_id: org_id.to_owned(),
        node_id: node_id.to_owned(),
        spec: make_spec(org_id),
    };
    let make_v2 = |org_id: &str,
                   flow_slug: &str,
                   connect_profile_slug: &str,
                   node_id: &str,
                   idempotency_key: &str| ProposalV2 {
        org_id: org_id.to_owned(),
        flow_slug: flow_slug.to_owned(),
        connect_profile_slug: connect_profile_slug.to_owned(),
        node_id: node_id.to_owned(),
        idempotency_key: idempotency_key.to_owned(),
        spec: make_spec(org_id),
    };

    let legacy_json = serde_json::to_value(make_legacy("org_01", "approve_retention")).unwrap();
    assert_eq!(legacy_json.as_object().unwrap().len(), 3);
    assert!(legacy_json.get("idempotency_key").is_none());
    assert!(legacy_json.get("flow_slug").is_none());
    assert!(legacy_json.get("connect_profile_slug").is_none());
    let roundtrip: Proposal = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(roundtrip.org_id, "org_01");
    assert_eq!(roundtrip.node_id, "approve_retention");

    let legacy_res = activities
        .run_propose_action("wf_legacy_1", make_legacy("org_01", "approve_retention"))
        .await
        .unwrap();
    assert_eq!(legacy_res.action_id, "act_custom_1");

    let custom_a = activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "estate-vip-churn-rescue",
            "store-primary",
            "approve_retention",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    assert_eq!(custom_a.action_id, "act_custom_1");

    let custom_b_same_key = activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "estate-vip-churn-rescue",
            "store-primary",
            "approve_retention",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    assert_eq!(custom_b_same_key.action_id, "act_custom_1");

    activities
        .run_propose_action_v2(make_v2(
            "org_02",
            "estate-vip-churn-rescue",
            "store-primary",
            "approve_retention",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "other-flow",
            "store-primary",
            "approve_retention",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "estate-vip-churn-rescue",
            "store-secondary",
            "approve_retention",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "estate-vip-churn-rescue",
            "store-primary",
            "approve_other",
            "vip-rescue-approval:abc",
        ))
        .await
        .unwrap();
    activities
        .run_propose_action_v2(make_v2(
            "org_01",
            "estate-vip-churn-rescue",
            "store-primary",
            "approve_retention",
            "vip-rescue-approval:def",
        ))
        .await
        .unwrap();

    let expected_custom = format!(
        "appr_{}",
        canonical_digest(
            "archway.approval.idempotency.v1",
            &json!({
                "orgId": "org_01",
                "flowSlug": "estate-vip-churn-rescue",
                "connectProfileSlug": "store-primary",
                "nodeId": "approve_retention",
                "key": "vip-rescue-approval:abc"
            }),
        )
        .unwrap()
    );
    let sent = captured_keys.lock().unwrap().clone();
    assert_eq!(sent.len(), 8);
    assert_eq!(sent[0], "wf_legacy_1:approve_retention");
    assert_eq!(sent[1], expected_custom);
    assert_eq!(sent[2], expected_custom);
    assert!(sent[1].starts_with("appr_"));
    assert_eq!(sent[1].len(), 69);
    assert_eq!(
        std::collections::BTreeSet::from([
            sent[1].clone(),
            sent[3].clone(),
            sent[4].clone(),
            sent[5].clone(),
            sent[6].clone(),
            sent[7].clone(),
        ])
        .len(),
        6
    );

    let delim_left =
        approval_idempotency_key_v2(&make_v2("org:a", "flow", "prof", "b", "c")).unwrap();
    let delim_right =
        approval_idempotency_key_v2(&make_v2("org", "flow", "prof", "a:b", "c")).unwrap();
    assert_ne!(delim_left, delim_right);

    for bad_scope in [
        make_v2("  ", "flow", "store-primary", "n", "k"),
        make_v2("org_01", "", "store-primary", "n", "k"),
        make_v2("org_01", "  ", "store-primary", "n", "k"),
        make_v2("org_01", "flow", "", "n", "k"),
        make_v2("org_01", "flow", "  ", "n", "k"),
        make_v2("org_01", "flow", "store-primary", " ", "k"),
    ] {
        assert_error(
            activities.run_propose_action_v2(bad_scope).await,
            "INVALID_IDEMPOTENCY_KEY",
            true,
        );
    }

    for bad in [
        "",
        "   ",
        "\t\n",
        "bad\nkey",
        "bad\rkey",
        "bad\0key",
        "bad\x7fkey",
    ] {
        assert_error(
            activities
                .run_propose_action_v2(make_v2(
                    "org_01",
                    "estate-vip-churn-rescue",
                    "store-primary",
                    "approve_retention",
                    bad,
                ))
                .await,
            "INVALID_IDEMPOTENCY_KEY",
            true,
        );
    }
    let oversized = "k".repeat(257);
    assert_error(
        activities
            .run_propose_action_v2(make_v2(
                "org_01",
                "estate-vip-churn-rescue",
                "store-primary",
                "approve_retention",
                &oversized,
            ))
            .await,
        "INVALID_IDEMPOTENCY_KEY",
        true,
    );
    assert_eq!(captured_keys.lock().unwrap().len(), 8);
}

#[tokio::test]
async fn claim_approval_execution_leases_atomically_over_dedupe_store_and_control_plane() {
    use axum::{
        extract::Path,
        http::{HeaderMap, StatusCode},
    };
    use flows_data::InMemoryDedupeStore;

    let shared_store = Arc::new(InMemoryDedupeStore::new());
    let services = WorkerServices {
        dedupe_store: Arc::clone(&shared_store) as Arc<dyn flows_data::DedupeStore>,
        ..WorkerServices::default()
    };
    let activities = FlowActivities::new(
        &services,
        ConnectClient::new("http://127.0.0.1:1", "tok"),
        ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );

    let claim_req = |org_id: &str, action_id: &str, ttl_sec: u64| ClaimApprovalExecutionInput {
        org_id: org_id.to_owned(),
        action_id: action_id.to_owned(),
        ttl_sec,
    };

    let winner = activities
        .run_claim_approval_execution(
            "wf_1",
            "run_1",
            "act_claim_1",
            claim_req("org_01", "act_shared_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(winner.claimed);

    let same_owner_retry = activities
        .run_claim_approval_execution(
            "wf_1",
            "run_1",
            "act_claim_1",
            claim_req("org_01", "act_shared_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(same_owner_retry.claimed);

    let sibling_contender = activities
        .run_claim_approval_execution(
            "wf_2",
            "run_2",
            "act_claim_1",
            claim_req("org_01", "act_shared_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(!sibling_contender.claimed);

    let other_org = activities
        .run_claim_approval_execution(
            "wf_2",
            "run_2",
            "act_claim_1",
            claim_req("org_02", "act_shared_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(other_org.claimed);

    let other_action = activities
        .run_claim_approval_execution(
            "wf_2",
            "run_2",
            "act_claim_1",
            claim_req("org_01", "act_shared_2", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(other_action.claimed);

    for (wf, run, act_id, req) in [
        ("", "run_1", "a1", claim_req("org_01", "act_1", 60)),
        ("wf_1", " ", "a1", claim_req("org_01", "act_1", 60)),
        ("wf_1", "run_1", "", claim_req("org_01", "act_1", 60)),
        ("wf_1", "run_1", "a1", claim_req("", "act_1", 60)),
        ("wf_1", "run_1", "a1", claim_req("org_01", " ", 60)),
        ("wf_1", "run_1", "a1", claim_req("org_01", "act_1", 0)),
        ("wf_1", "run_1", "a1", claim_req("org_01", "act_1", 3601)),
    ] {
        assert_error(
            activities
                .run_claim_approval_execution(wf, run, act_id, req)
                .await,
            "INVALID_ARGS",
            true,
        );
    }

    type DedupeRequestLog = Vec<(String, String, String, Value)>;
    let seen_requests: Arc<Mutex<DedupeRequestLog>> = Arc::new(Mutex::new(Vec::new()));
    let owners: Arc<Mutex<std::collections::HashMap<(String, String), String>>> =
        Arc::new(Mutex::new(std::collections::HashMap::new()));
    let seen_srv = Arc::clone(&seen_requests);
    let owners_srv = Arc::clone(&owners);
    let cp_secret = "cp_test_secret".to_owned();
    let cp_secret_srv = cp_secret.clone();
    let cp_router = Router::new().route(
        "/internal/dedupe/{org}/{scope}/{key}",
        post(
            move |Path((org, scope, key)): Path<(String, String, String)>,
                  headers: HeaderMap,
                  body: axum::body::Bytes| {
                let seen_srv = Arc::clone(&seen_srv);
                let owners_srv = Arc::clone(&owners_srv);
                let secret = cp_secret_srv.clone();
                async move {
                    let sig = headers
                        .get("x-archway-internal-signature")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default();
                    let path = format!("/internal/dedupe/{org}/{scope}/{key}");
                    if !crate::control_plane::verify_internal_signature(
                        &secret,
                        "POST",
                        &path,
                        &body,
                        sig,
                        crate::control_plane::unix_secs_now(),
                    ) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"ok": false})));
                    }
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    seen_srv.lock().unwrap().push((
                        org.clone(),
                        scope.clone(),
                        key.clone(),
                        parsed.clone(),
                    ));
                    let owner = parsed["ownerId"].as_str().unwrap_or_default().to_owned();
                    let mut guard = owners_srv.lock().unwrap();
                    let map_key = (org, format!("{scope}:{key}"));
                    let duplicate = match guard.get(&map_key) {
                        Some(existing) if existing != &owner => true,
                        _ => {
                            guard.insert(map_key, owner);
                            false
                        }
                    };
                    (
                        StatusCode::OK,
                        Json(json!({"ok": true, "duplicate": duplicate})),
                    )
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move { axum::serve(listener, cp_router).await.unwrap() });

    let cp_client = ControlPlaneClient::new(&format!("http://{addr}"), &cp_secret).unwrap();
    let cp_services = WorkerServices {
        dedupe_store: Arc::new(crate::control_plane::ControlPlaneDedupeStore::new(
            cp_client.clone(),
        )),
        ..WorkerServices::default()
    };
    let cp_activities = FlowActivities::new(
        &cp_services,
        ConnectClient::new("http://127.0.0.1:1", "tok"),
        ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
        cp_client,
    );

    let cp_first = cp_activities
        .run_claim_approval_execution(
            "wf_cp_1",
            "run_cp_1",
            "act_1",
            claim_req("org_01", "act_http_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(cp_first.claimed);

    let cp_second = cp_activities
        .run_claim_approval_execution(
            "wf_cp_2",
            "run_cp_2",
            "act_1",
            claim_req("org_01", "act_http_1", APPROVAL_EXEC_LEASE_TTL_SEC),
        )
        .await
        .unwrap();
    assert!(!cp_second.claimed);

    let recorded = seen_requests.lock().unwrap().clone();
    assert_eq!(recorded.len(), 2);
    let expected_hash = approval_exec_claim_key_hash("org_01", "act_http_1").unwrap();
    assert_eq!(recorded[0].0, "org_01");
    assert_eq!(recorded[0].1, APPROVAL_EXEC_DEDUPE_SCOPE);
    assert_eq!(recorded[0].2, expected_hash);
    assert_eq!(recorded[0].3["ttlSec"], json!(60));
    assert!(recorded[0].3["ownerId"].is_string());
    assert_ne!(recorded[0].3["ownerId"], recorded[1].3["ownerId"]);

    srv.abort();
}
