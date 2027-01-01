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
async fn unconfigured_ledger_fails_closed_only_on_ledger_activities() {
    use flows_sandbox::{SandboxLimits, TransformSpec};

    let services = WorkerServices::default();
    let activities = FlowActivities::new(
        &services,
        ConnectClient::new("", ""),
        None,
        ControlPlaneClient::new("", "").unwrap(),
    );
    let sandbox_out = activities
        .run_sandbox(SandboxRunInput {
            org_id: "org_a".into(),
            wasm_base64: None,
            transform_spec: Some(TransformSpec::Identity),
            js_source: None,
            input: json!({ "ok": true }),
            limits: SandboxLimits::default(),
        })
        .await
        .unwrap();
    assert_eq!(sandbox_out, json!({ "ok": true }));

    let complete_err = activities
        .run_complete_action(
            CompleteAction::new(
                Warrant {
                    action_id: "act_1".into(),
                    warrant_id: "war_1".into(),
                    org_id: "org_a".into(),
                    token: "war_v1.x.y".into(),
                    payload_sha256: "a".repeat(64),
                    claims: None,
                },
                "succeeded",
                None,
            ),
            ShadowContext::default(),
        )
        .await;
    assert_error(complete_err, "LEDGER_UNCONFIGURED", true);
}

#[tokio::test]
async fn standalone_approvals_issue_verify_complete_and_fail_closed_with_configured_ledger() {
    let secret = crate::ledger::derive_standalone_approval_secret("standalone-unit-secret");
    let digest = "b".repeat(64);
    let req = || StandaloneWarrantRequest {
        org_id: "org_a".into(),
        action_id: "local_act_0123456789abcdef".into(),
        action: "orders.refund".into(),
        payload_sha256: digest.clone(),
    };

    // 1. Standalone enabled with ledger=None issues a reference with no raw token and verifies cleanly.
    let standalone_services = WorkerServices {
        standalone_approval_secret: Some(secret.clone()),
        ..WorkerServices::default()
    };
    let standalone = FlowActivities::new(
        &standalone_services,
        ConnectClient::new("http://127.0.0.1:1", "tok"),
        None,
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );
    let warrant_ref = standalone.run_issue_standalone_warrant(req()).unwrap();
    assert!(!warrant_ref.to_string().contains("war_v1."));
    let parsed: crate::ledger::WarrantReference = serde_json::from_value(warrant_ref).unwrap();
    assert!(parsed.claims.warrant_id.starts_with("local_war_"));
    assert_eq!(parsed.claims.org_id, "org_a");
    assert_eq!(parsed.claims.action_id, "local_act_0123456789abcdef");
    assert_eq!(parsed.claims.action, "orders.refund");
    assert_eq!(parsed.claims.payload_sha256, digest);

    let warrant = Warrant {
        token: parsed.sha256.clone(),
        org_id: parsed.claims.org_id.clone(),
        action_id: parsed.claims.action_id.clone(),
        warrant_id: parsed.claims.warrant_id.clone(),
        payload_sha256: parsed.claims.payload_sha256.clone(),
        claims: Some(parsed.claims.clone()),
    };
    assert!(verify_standalone_warrant(&secret, &warrant, "org_a").is_ok());
    assert_eq!(
        verify_standalone_warrant(&secret, &warrant, "other_org").unwrap_err(),
        "WARRANT_ORG_MISMATCH"
    );
    let wrong_secret = crate::ledger::derive_standalone_approval_secret("different-secret");
    assert_eq!(
        verify_standalone_warrant(&wrong_secret, &warrant, "org_a").unwrap_err(),
        "WARRANT_INVALID"
    );
    let mut tampered = warrant.clone();
    tampered.token = format!("sha256:{}", "0".repeat(64));
    assert_eq!(
        verify_standalone_warrant(&secret, &tampered, "org_a").unwrap_err(),
        "WARRANT_INVALID"
    );

    // Non-local_act_ action ID is rejected even in standalone mode.
    let mut non_local = req();
    non_local.action_id = "act_external_1234".into();
    assert_error(
        standalone.run_issue_standalone_warrant(non_local),
        "WARRANT_INVALID",
        true,
    );

    // Complete action succeeds for local_act_ in standalone mode.
    let completed = standalone
        .run_complete_action(
            CompleteAction::new(warrant.clone(), "succeeded", None),
            ShadowContext::default(),
        )
        .await
        .unwrap();
    assert_eq!(completed.action_id, "local_act_0123456789abcdef");
    assert_eq!(completed.status, "succeeded");
    assert!(completed.receipt_id.starts_with("local_rcpt_"));

    // 2. Configured Action Ledger ALWAYS disables standalone approvals and refuses local_act_* fail-closed.
    let ledger = MockLedger::start("org_a", &[], "succeeded").await;
    let with_ledger = FlowActivities::new(
        &standalone_services,
        ConnectClient::new("http://127.0.0.1:1", "tok"),
        ledger.client.clone(),
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );
    assert!(with_ledger.standalone_approval_secret.is_none());
    assert_error(
        with_ledger.run_issue_standalone_warrant(req()),
        "STANDALONE_APPROVAL_DISABLED",
        true,
    );
    let call = ToolCall {
        org_id: "org_a".into(),
        connect_profile_slug: "primary".into(),
        tool: "orders.refund".into(),
        schema_hash: format!("sha256:{}", "a".repeat(64)),
        args: json!({"orderId": "ord_1"}),
        idempotency_key: None,
        read_only: false,
        enforce_classification: None,
        flow_slug: None,
        run_id: None,
        step_id: None,
    };
    assert_error(
        execute_governed_tool(
            &ledger.client,
            &with_ledger.connect,
            GovernedCall { call, warrant },
        )
        .await,
        "WARRANT_INVALID",
        true,
    );
}

#[tokio::test]
async fn connect_tools_propagate_simulated_meta_without_mutating_output_or_breaking_replay_json() {
    let server = MockConnect::start("org_01", "primary", "dev").await;
    let connect = ConnectClient::new(&server.endpoint.url, &server.endpoint.bearer);

    // 1. Governed tool call with `_meta: { simulated: true, mode: "demo" }` propagates `simulated: true`
    //    on GovernedResult while leaving schema-pinned `output` untouched.
    let expected = json!({"order": 42, "refunded": true});
    server.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected,
        "_meta": {"simulated": true, "mode": "demo"}
    })));
    let ledger = MockLedger::start("org_01", &[], "succeeded").await;
    let demo_res = execute_governed_tool(&ledger.client, &connect, governed())
        .await
        .unwrap();
    assert!(demo_res.simulated);
    assert_eq!(demo_res.output, expected);
    let demo_json = serde_json::to_value(&demo_res).unwrap();
    assert_eq!(demo_json["simulated"], json!(true));
    assert_eq!(demo_json["output"], expected);

    // 2. Normal live governed tool call keeps `simulated: false` and omits `"simulated"` on the wire
    //    for byte-identical Temporal replay compatibility with pre-existing histories.
    server.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected
    })));
    let live_ledger = MockLedger::start("org_01", &[], "succeeded").await;
    let live_res = execute_governed_tool(&live_ledger.client, &connect, governed())
        .await
        .unwrap();
    assert!(!live_res.simulated);
    assert_eq!(live_res.output, expected);
    let live_json = serde_json::to_value(&live_res).unwrap();
    assert!(live_json.get("simulated").is_none());

    // 3. Legacy f7681eb GovernedResult JSON lacking `simulated` deserializes cleanly as `false`.
    let legacy: GovernedResult = serde_json::from_value(json!({
        "output": {"order": 42},
        "action_id": "act_legacy",
        "receipt_id": "rcpt_legacy"
    }))
    .unwrap();
    assert!(!legacy.simulated);
    assert_eq!(legacy.output, json!({"order": 42}));

    // 4. Ungoverned Connect tool activity helper propagates `simulated` while preserving `value`.
    let activities = FlowActivities::new(
        &WorkerServices::default(),
        connect,
        None,
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );
    server.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected,
        "_meta": {"simulated": true, "mode": "demo"}
    })));
    let demo_tool = activities
        .run_invoke_tool_with_meta(
            ToolCall {
                org_id: "org_01".into(),
                connect_profile_slug: "primary".into(),
                tool: "echo".into(),
                schema_hash: MockConnect::pin(),
                args: json!({"order": 42}),
                idempotency_key: None,
                read_only: true,
                enforce_classification: Some(flows_kernel::ir::SideEffects::None),
                flow_slug: Some("demo-flow".into()),
                run_id: Some("run_1".into()),
                step_id: Some("step_1".into()),
            },
            ShadowContext::default(),
        )
        .await
        .unwrap();
    assert!(demo_tool.simulated);
    assert_eq!(demo_tool.value, expected);
    let demo_tool_json = serde_json::to_value(&demo_tool).unwrap();
    assert_eq!(demo_tool_json["simulated"], json!(true));
    assert_eq!(demo_tool_json["value"], expected);
    assert_eq!(
        serde_json::from_value::<ToolCallOutput>(demo_tool_json).unwrap(),
        demo_tool
    );

    server.set_tool_result(None);
    let live_tool = activities
        .run_invoke_tool_with_meta(
            ToolCall {
                org_id: "org_01".into(),
                connect_profile_slug: "primary".into(),
                tool: "echo".into(),
                schema_hash: MockConnect::pin(),
                args: json!({"order": 42}),
                idempotency_key: None,
                read_only: true,
                enforce_classification: Some(flows_kernel::ir::SideEffects::None),
                flow_slug: Some("live-flow".into()),
                run_id: Some("run_2".into()),
                step_id: Some("step_2".into()),
            },
            ShadowContext::default(),
        )
        .await
        .unwrap();
    assert!(!live_tool.simulated);
    assert_eq!(live_tool.value, json!({"order": 42}));
    let live_tool_json = serde_json::to_value(&live_tool).unwrap();
    assert!(live_tool_json.get("simulated").is_none());
    assert_eq!(live_tool_json["value"], json!({"order": 42}));
    assert_eq!(
        serde_json::from_value::<ToolCallOutput>(live_tool_json).unwrap(),
        live_tool
    );
}
