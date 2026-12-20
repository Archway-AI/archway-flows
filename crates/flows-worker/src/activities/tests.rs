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

struct MockLedger {
    url: String,
    client: ActionLedgerClient,
    completions: Arc<Mutex<Vec<Value>>>,
    server: JoinHandle<()>,
}

impl Drop for MockLedger {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl MockLedger {
    async fn start(verified_org: &str, statuses: &[StatusCode], sealed_status: &str) -> Self {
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
