#[path = "support/connect.rs"]
mod connect;
#[path = "support/ledger.rs"]
mod ledger;
#[path = "support/runtime.rs"]
mod runtime;

use std::{collections::BTreeMap, time::Duration};

use connect::Connect;
use flows_worker::{
    bridge::{WorkerConfig, WorkerHandle, start_worker_and_bridge},
    control_plane::{sign_internal_request, unix_secs_now},
    ledger::{ActionLedgerClient, decode_unverified_claims, verify_receipt_chain},
    workflow::FlowRun,
};
use hmac::{Hmac, Mac};
use ledger::Ledger;
use reqwest::{Client, RequestBuilder};
use runtime::{
    API_TOKEN, BRIDGE_SECRET, INTERNAL_SECRET, Result as TestResult, Services, WEBHOOK_SECRET,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use temporalio_client::{WorkflowExecutionStatus, WorkflowHandle};
use temporalio_common::protos::temporal::api::history::v1::{History, history_event::Attributes};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    WorkflowContext, WorkflowResult,
    workflow_replayer::{
        WorkflowReplayError, WorkflowReplayFailure, WorkflowReplayer, WorkflowReplayerOptions,
    },
};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use uuid::Uuid;

const READ: &str = "shopify_getOrder";
const WRITE: &str = "gorgias_addInternalNote";
const NOTIFY: &str = "slack_postMessage";
const LEDGER_TOKEN: &str = "loopback-ledger";
const WAIT: Duration = Duration::from_secs(30);
type Steps = BTreeMap<String, Value>;

#[derive(Deserialize)]
struct Run {
    workflow_id: String,
    run_id: String,
}

struct Harness {
    services: Services,
    http: Client,
}

fn order_event(id: &str) -> Value {
    json!({
        "event_id":id, "event_name":"order_created",
        "properties":{
            "order_id":"ord_1001", "total_cents":75000, "currency":"USD",
            "is_first_order":false, "line_items":[{"tags":["pre-order"]}]
        },
        "identity":{"user_id":"cust_42"}
    })
}

impl Harness {
    fn webhook(&self, id: &str) -> RequestBuilder {
        let body = order_event(id).to_string();
        let timestamp = unix_secs_now();
        let mut mac = Hmac::<Sha256>::new_from_slice(WEBHOOK_SECRET.as_bytes()).unwrap();
        mac.update(format!("{timestamp}.").as_bytes());
        mac.update(body.as_bytes());
        let digest = hex::encode(mac.finalize().into_bytes());
        self.http
            .post(format!(
                "{}/v1/ingress/connections/demo",
                self.services.api_url
            ))
            .header("x-archway-signature", format!("t={timestamp},v1={digest}"))
            .header("content-type", "application/json")
            .body(body)
    }

    async fn start(&self, event: &str) -> TestResult<Run> {
        Self::deliver(self.webhook(event)).await
    }

    async fn deliver(request: RequestBuilder) -> TestResult<Run> {
        let response = request.send().await?;
        let status = response.status();
        let body: Value = response.json().await?;
        assert_eq!(status, 202, "{body}");
        assert_eq!(body["status"], "accepted");
        assert_eq!(body["started"].as_array().unwrap().len(), 1);
        Ok(serde_json::from_value(body["started"][0].clone())?)
    }

    fn bridge_post(&self, path: &str, body: &Value) -> RequestBuilder {
        let bytes = body.to_string();
        let signature = sign_internal_request(
            BRIDGE_SECRET,
            "POST",
            path,
            bytes.as_bytes(),
            unix_secs_now(),
        );
        self.http
            .post(format!("http://{}{path}", self.services.bridge))
            .header("x-archway-internal-signature", signature)
            .header("content-type", "application/json")
            .body(bytes)
    }

    async fn check_bridge(&self, run: &Run, flow: &Value) -> TestResult<()> {
        let health = self
            .http
            .get(format!("http://{}/healthz", self.services.bridge))
            .send()
            .await?;
        assert_eq!(health.status(), 200);
        assert_eq!(health.json::<Value>().await?, json!({"ok":true}));
        let row = self.get(run, "").await?;
        let event_id = row["trigger_event_id"].as_str().unwrap();
        let body = json!({
            "workflowId":run.workflow_id, "orgId":row["org_id"], "flowId":row["flow_id"],
            "flowSlug":flow["slug"], "flowVersionId":row["flow_version_id"], "runRecordId":row["id"],
            "triggerEventId":event_id, "definition":flow, "event":order_event(event_id)
        });
        let path = "/workflows/start";
        let tampered = self
            .bridge_post(path, &body)
            .body(format!("{body} "))
            .send()
            .await?;
        assert_eq!(tampered.status(), 401);
        let response = self.bridge_post(path, &body).send().await?;
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.json::<Value>().await?,
            json!({
                "alreadyExists":true, "workflowId":run.workflow_id, "runId":run.run_id
            })
        );
        Ok(())
    }

    async fn signal(&self, run: &Run, decision: &Value) -> TestResult<()> {
        let path = format!(
            "/workflows/{}/signal/decision",
            run.workflow_id.replace(':', "%3A")
        );
        let response = self.bridge_post(&path, decision).send().await?;
        assert_eq!(response.status(), 200);
        assert_eq!(response.json::<Value>().await?, json!({"ok":true}));
        Ok(())
    }

    async fn get(&self, run: &Run, suffix: &str) -> TestResult<Value> {
        let url = format!("{}/v1/runs/{}{suffix}", self.services.api_url, run.run_id);
        Ok(self
            .http
            .get(url)
            .bearer_auth(API_TOKEN)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn steps(&self, run: &Run) -> TestResult<Steps> {
        let body = self.get(run, "/steps").await?;
        assert!(!body.to_string().contains("war_v1."));
        let rows = body["steps"].as_array().unwrap();
        let mut steps = Steps::new();
        for row in rows {
            let node = row["node_id"].as_str().unwrap();
            assert!(steps.insert(node.into(), row.clone()).is_none());
        }
        Ok(steps)
    }

    async fn pending(&self, worker: &WorkerHandle, run: &Run) -> TestResult<String> {
        let workflow = run.handle(worker);
        timeout(WAIT, async {
            loop {
                let row = self.get(run, "").await?;
                assert_ne!(row["status"], "failed", "{}", row["error_summary"]);
                if row["status"] == "waiting_approval" {
                    let history = workflow
                        .fetch_history(Default::default())
                        .into_events()
                        .await?;
                    if history.iter().any(|e| {
                        matches!(
                            e.attributes,
                            Some(Attributes::TimerStartedEventAttributes(_))
                        )
                    }) {
                        break;
                    }
                }
                sleep(Duration::from_millis(80)).await;
            }
            TestResult::Ok(())
        })
        .await
        .map_err(|_| "expected waiting_approval and a durable timer")??;
        let steps = self.steps(run).await?;
        assert_eq!(
            steps["check_preorder_or_first"]["output_json"]["result"],
            true
        );
        assert_eq!(
            steps["fetch_order_context"]["output_json"],
            json!({"orderId":"ord_1001","found":true})
        );
        assert_eq!(steps["approve_hold"]["status"], "waiting_approval");
        Ok(steps["approve_hold"]["ledger_action_id"]
            .as_str()
            .unwrap()
            .into())
    }

    async fn succeeded(
        &self,
        worker: &WorkerHandle,
        run: &Run,
        decision: &str,
        action: &str,
    ) -> TestResult<Steps> {
        let workflow = run.handle(worker);
        let result = timeout(WAIT, workflow.get_result(Default::default())).await??;
        assert_eq!(result["status"], "succeeded");
        let row = self.get(run, "").await?;
        assert_eq!(row["status"], "succeeded");
        assert_eq!(row["workflow_id"], run.workflow_id);
        let steps = self.steps(run).await?;
        for step in steps.values() {
            assert_eq!(step["status"], "succeeded");
            for key in ["input_sha256", "output_sha256"] {
                assert!(
                    step[key]
                        .as_str()
                        .is_some_and(|digest| digest.trim_start_matches("sha256:").len() == 64)
                );
            }
        }
        let approval = &steps["approve_hold"];
        assert_eq!(approval["output_json"]["decision"], decision);
        assert_eq!(approval["ledger_action_id"], action);
        assert!(approval["ledger_receipt_id"].is_string());
        Ok(steps)
    }

    async fn failed(&self, worker: &WorkerHandle, run: &Run, node: &str) -> TestResult<Value> {
        let workflow = run.handle(worker);
        assert!(
            timeout(WAIT, workflow.get_result(Default::default()))
                .await?
                .is_err()
        );
        assert_eq!(
            workflow.describe(Default::default()).await?.status(),
            WorkflowExecutionStatus::Failed
        );
        assert_eq!(self.get(run, "").await?["status"], "failed");
        let step = self.steps(run).await?.remove(node).unwrap();
        assert_eq!(step["status"], "failed");
        Ok(step)
    }
}

impl Run {
    fn handle(&self, worker: &WorkerHandle) -> WorkflowHandle<temporalio_client::Client, FlowRun> {
        worker
            .client
            .get_workflow_handle::<FlowRun>(&self.workflow_id)
    }
}

#[workflow]
#[derive(Default)]
struct MutatedFlowRun {}

#[workflow_methods]
impl MutatedFlowRun {
    #[run(name = "FlowRun")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, _input: Value) -> WorkflowResult<Value> {
        ctx.timer(Duration::from_secs(1)).await;
        Ok(Value::Null)
    }
}

async fn replay(worker: &WorkerHandle, approved: &Run, rejected: &Run) -> TestResult<()> {
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;
    for run in [approved, rejected] {
        let workflow = run.handle(worker);
        let events = workflow
            .fetch_history(Default::default())
            .into_events()
            .await?;
        assert!(events.iter().any(|e| matches!(&e.attributes,
            Some(Attributes::WorkflowExecutionSignaledEventAttributes(signal)) if signal.signal_name == "ledger.decision")));
        assert!(events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerCanceledEventAttributes(_))
        )));
        for event in &events {
            let Some(Attributes::ActivityTaskScheduledEventAttributes(task)) = &event.attributes
            else {
                continue;
            };
            let name = task.activity_type.as_ref().unwrap().name.as_str();
            let policy = task.retry_policy.as_ref().unwrap();
            let payloads = &task.input.as_ref().unwrap().payloads;
            assert_eq!(payloads.len(), 1);
            let input: Value = serde_json::from_slice(&payloads[0].data)?;
            assert!(input.get("steps").is_none());
            match name {
                "ledger.execute_governed_tool" => {
                    assert_eq!(policy.maximum_attempts, 1);
                    assert!(input["call"].get("steps").is_none());
                    assert!(
                        input["warrant"]["token"]
                            .as_str()
                            .unwrap()
                            .starts_with("war_v1.")
                    );
                }
                "connect.invoke_tool" => {
                    assert_eq!(policy.maximum_attempts, 3);
                    assert!(
                        policy
                            .non_retryable_error_types
                            .iter()
                            .any(|t| t == "SCHEMA_HASH_MISMATCH")
                    );
                    assert!(input.get("warrant").is_none());
                }
                "control_plane.record_step" => assert!(!input.to_string().contains("war_v1.")),
                _ => {}
            }
        }
        replayer.replay_workflow(History { events }.into()).await?;
    }
    let mutated = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<MutatedFlowRun>()?
            .build(),
    )?;
    let result = mutated
        .replay_workflow(approved.handle(worker).fetch_history(Default::default()))
        .await;
    assert!(
        matches!(
            result,
            Err(WorkflowReplayError::Replay(
                WorkflowReplayFailure::Nondeterminism { .. }
            ))
        ),
        "{result:?}"
    );
    Ok(())
}

async fn failures(
    h: &Harness,
    worker: &WorkerHandle,
    connect: &Connect,
    ledger: &Ledger,
    client: &ActionLedgerClient,
) -> TestResult<()> {
    let reads = connect.count(READ);
    connect.drift(READ, true);
    let drifted = h.start("evt_order_003").await?;
    let step = h.failed(worker, &drifted, "fetch_order_context").await?;
    assert!(
        step["error_summary"]
            .as_str()
            .unwrap()
            .contains("SCHEMA_HASH_MISMATCH")
    );
    assert_eq!(connect.count(READ), reads);
    connect.drift(READ, false);

    connect.drift(WRITE, true);
    let drifted = h.start("evt_order_004").await?;
    let action = h.pending(worker, &drifted).await?;
    h.signal(&drifted, &ledger.approve(&action)).await?;
    let step = h.failed(worker, &drifted, "hold_order_and_note").await?;
    assert!(
        step["error_summary"]
            .as_str()
            .unwrap()
            .contains("SCHEMA_HASH_MISMATCH")
    );
    assert_eq!(ledger.outcome(&action).as_deref(), Some("failed"));
    assert_eq!(step["ledger_action_id"], action);
    assert!(step["ledger_receipt_id"].is_string());
    assert_eq!(connect.count(WRITE), 1);
    connect.drift(WRITE, false);

    let killed = h.start("evt_order_005").await?;
    let action = h.pending(worker, &killed).await?;
    let decision = ledger.approve(&action);
    ledger.set_kill_switch(true);
    h.signal(&killed, &decision).await?;
    h.failed(worker, &killed, "hold_order_and_note").await?;
    assert!(ledger.verifications(&action) > 0);
    assert_eq!(connect.count(WRITE), 1);
    let spec = json!({
        "action":"commerce.order.hold_fulfillment", "target":"order:ord_1001",
        "input":{"orderId":"ord_1001"}, "risk":"high"
    });
    let denied = client.propose_action(&spec, "denied-check").await?;
    assert_eq!(denied.action.status, "denied");
    let replayed = client.propose_action(&spec, "denied-check").await?;
    assert!(replayed.replayed);
    assert_eq!(replayed.action.id, denied.action.id);
    ledger.set_kill_switch(false);

    connect.fail_after_send(WRITE, true);
    let ambiguous = h.start("evt_order_006").await?;
    let action = h.pending(worker, &ambiguous).await?;
    let mut decision = ledger.approve(&action);
    let token = decision["warrant"].take();
    let claims = decode_unverified_claims(token.as_str().unwrap())?;
    decision["warrant"] = json!({
        "token":token, "actionId":action, "warrantId":claims.warrant_id, "payloadSha256":claims.payload_sha256
    });
    h.signal(&ambiguous, &decision).await?;
    let step = h.failed(worker, &ambiguous, "hold_order_and_note").await?;
    assert_eq!(step["ledger_action_id"], action);
    assert!(step["ledger_receipt_id"].is_string());
    assert_eq!(ledger.outcome(&action).as_deref(), Some("unknown"));
    assert_eq!(connect.count(WRITE), 2);
    assert_eq!(connect.keys(WRITE)[1], (Some(action.clone()), Some(action)));
    Ok(())
}

async fn approval_exits(
    h: &Harness,
    config: WorkerConfig,
    ledger: &Ledger,
    mut flow: Value,
) -> TestResult<()> {
    let worker = start_worker_and_bridge(WorkerConfig {
        poll_interval_sec: Some(1),
        ..config
    })
    .await?;
    let cancelled = h.start("evt_order_007").await?;
    let action = h.pending(&worker, &cancelled).await?;
    h.signal(
        &cancelled,
        &json!({"action_id":action,"decision":"cancelled"}),
    )
    .await?;
    let workflow = cancelled.handle(&worker);
    assert!(
        timeout(WAIT, workflow.get_result(Default::default()))
            .await?
            .is_err()
    );
    assert_eq!(
        workflow.describe(Default::default()).await?.status(),
        WorkflowExecutionStatus::Canceled
    );
    assert_eq!(h.get(&cancelled, "").await?["status"], "cancelled");

    let nodes = flow["nodes"].as_array_mut().unwrap();
    let notify = nodes
        .iter_mut()
        .find(|n| n["id"] == "notify_declined")
        .unwrap();
    *notify = json!({"id":"notify_declined","type":"noop"});
    h.services.apply(&flow)?;
    let polled = h.start("evt_order_008").await?;
    let action = h.pending(&worker, &polled).await?;
    ledger.reject(&action);
    let steps = h.succeeded(&worker, &polled, "rejected", &action).await?;
    assert!(steps.contains_key("notify_declined"));
    let approval = flow["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == "approve_hold")
        .unwrap();
    approval["expiresInSec"] = json!(1);
    h.services.apply(&flow)?;
    let expired = h.start("evt_order_009").await?;
    let workflow = expired.handle(&worker);
    timeout(WAIT, workflow.get_result(Default::default())).await??;
    let steps = h.steps(&expired).await?;
    assert_eq!(steps["approve_hold"]["output_json"]["decision"], "expired");
    assert!(steps["approve_hold"]["ledger_receipt_id"].is_string());
    assert_eq!(steps["notify_declined"]["status"], "succeeded");
    timeout(WAIT, worker.shutdown()).await??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phase0_e2e() -> TestResult<()> {
    flows_worker::init_crypto_provider();
    let org = format!("org_{}", Uuid::new_v4().simple());
    let services = Services::start(&org).await?;
    let connect = Connect::start().await;
    let ledger = Ledger::new(&org, LEDGER_TOKEN);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let ledger_url = format!("http://{}", listener.local_addr()?);
    let ledger_client = ActionLedgerClient::new(&ledger_url, LEDGER_TOKEN)?;
    let router = ledger.router();
    let ledger_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = WorkerConfig {
        temporal_address: services.temporal_address.clone(),
        namespace: "default".into(),
        task_queue: format!("phase0-{org}"),
        bridge_secret: BRIDGE_SECRET.into(),
        control_plane_url: services.api_url.clone(),
        internal_secret: INTERNAL_SECRET.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        ledger_url,
        ledger_token: LEDGER_TOKEN.into(),
        bind: services.bridge,
        poll_interval_sec: None,
    };
    let h = Harness {
        services,
        http: Client::builder().timeout(WAIT).build()?,
    };
    let first = start_worker_and_bridge(config.clone()).await?;
    let pins = connect.pins().await;
    let mut flow: Value = serde_json::from_str(include_str!(
        "../../../examples/commerce-order-review.flow.json"
    ))?;
    for node in flow["nodes"].as_array_mut().unwrap() {
        if let Some(tool) = node["tool"].as_str() {
            node["schemaHash"] = pins[tool].clone().into();
        }
    }
    h.services.apply(&flow)?;
    let original = h.webhook("evt_order_001");
    let approved = Harness::deliver(original.try_clone().unwrap()).await?;
    let action = h.pending(&first, &approved).await?;
    assert_eq!(
        ledger
            .proposed_action(&format!("{}:approve_hold", approved.workflow_id))
            .as_ref(),
        Some(&action)
    );
    h.check_bridge(&approved, &flow).await?;
    assert_eq!(connect.args(READ), [json!({"orderId":"ord_1001"})]);
    assert_eq!(connect.count(WRITE), 0);
    timeout(WAIT, first.shutdown()).await??;
    eprintln!("Worker 1 drained during approval; resuming the same run on worker 2");
    let worker = start_worker_and_bridge(config.clone()).await?;
    h.signal(
        &approved,
        &json!({"action_id":"other-action","decision":"rejected"}),
    )
    .await?;
    let decision = ledger.approve(&action);
    h.signal(&approved, &decision).await?;
    let steps = h.succeeded(&worker, &approved, "approved", &action).await?;
    assert_eq!(steps["hold_order_and_note"]["ledger_action_id"], action);
    let completion = &steps["hold_order_and_note"]["ledger_receipt_id"];
    assert!(completion.is_string());
    assert!(!steps.contains_key("notify_declined"));
    assert_eq!(connect.count(READ), 1);
    assert_eq!(
        connect.keys(WRITE),
        [(Some(action.clone()), Some(action.clone()))]
    );
    assert_eq!(
        connect.args(WRITE),
        [json!({"orderId":"ord_1001","note":"Approved manual hold for order ord_1001"})]
    );
    assert!(ledger.verifications(&action) > 0);
    assert_eq!(ledger.outcome(&action).as_deref(), Some("succeeded"));
    assert!(
        ledger_client
            .verify_warrant(decision["warrant"].as_str().unwrap())
            .await
            .is_err()
    );

    let duplicate = original.send().await?;
    assert_eq!(duplicate.status(), 202);
    let body = duplicate.json::<Value>().await?;
    assert_eq!(body["status"], "duplicate");
    assert_eq!(body["started"], json!([]));
    assert_eq!(body["duplicates"][0]["workflow_id"], approved.workflow_id);
    h.check_bridge(&approved, &flow).await?;
    let latest = approved
        .handle(&worker)
        .describe(Default::default())
        .await?;
    assert_eq!(latest.run_id(), approved.run_id);
    assert_eq!(connect.count(WRITE), 1);

    let rejected = h.start("evt_order_002").await?;
    let rejected_id = h.pending(&worker, &rejected).await?;
    h.signal(&rejected, &ledger.reject(&rejected_id)).await?;
    let rejected_steps = h
        .succeeded(&worker, &rejected, "rejected", &rejected_id)
        .await?;
    assert!(rejected_steps.contains_key("notify_declined"));
    assert!(!rejected_steps.contains_key("hold_order_and_note"));
    assert_eq!(
        connect.args(NOTIFY),
        [json!({"channel":"#ops-orders","text":"Order review not approved (rejected): ord_1001"})]
    );
    assert_eq!(connect.count(WRITE), 1);
    replay(&worker, &approved, &rejected).await?;
    let query = format!("WorkflowId = '{}'", approved.workflow_id);
    assert_eq!(
        worker
            .client
            .count_workflows(query, Default::default())
            .await?
            .count(),
        1
    );
    eprintln!(
        "Approval and rejection histories replayed, timer mutation rejected, duplicate suppressed"
    );

    failures(&h, &worker, &connect, &ledger, &ledger_client).await?;
    timeout(WAIT, worker.shutdown()).await??;
    approval_exits(&h, config, &ledger, flow).await?;
    assert_eq!(connect.count(NOTIFY), 1);
    assert_eq!(connect.count(WRITE), 2);
    eprintln!("Cancelled signal, unsignalled polling and approval expiry verified");
    let receipts = ledger_client.list_receipts().await?;
    let chain = verify_receipt_chain(&org, &receipts)?;
    assert_eq!(chain.head_seq, receipts.len() as u64);
    assert!(
        receipts
            .iter()
            .any(|r| completion == &r.id && r.action_id.as_deref() == Some(&action))
    );
    eprintln!(
        "Drift, kill switch and ambiguous write verified, {} receipts verified offline",
        chain.head_seq
    );
    ledger_server.abort();
    Ok(())
}
