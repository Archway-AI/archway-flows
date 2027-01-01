#[path = "support/connect.rs"]
mod connect;
#[path = "support/ledger.rs"]
mod ledger;
#[path = "support/ledger_faults.rs"]
mod ledger_faults;
#[path = "support/ledger_policy.rs"]
mod ledger_policy;
#[path = "support/ledger_review.rs"]
mod ledger_review;
#[path = "support/runtime.rs"]
mod runtime;

use std::{collections::BTreeMap, time::Duration};

use connect::Connect;
use flows_worker::{
    bridge::{WorkerConfig, WorkerHandle, WorkerServices, start_worker_and_bridge},
    connect::{ConnectEndpoint, ConnectEndpointResolver},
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
use temporalio_common::protos::temporal::api::{
    enums::v1::TimeoutType,
    failure::v1::failure::FailureInfo,
    history::v1::{History, history_event::Attributes},
};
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
    org_id: String,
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

    fn signal_request(&self, run: &Run, decision: &Value) -> RequestBuilder {
        let path = format!(
            "/workflows/{}/signal/decision",
            run.workflow_id.replace(':', "%3A")
        );
        self.bridge_post(&path, decision)
    }

    async fn signal(&self, run: &Run, decision: &Value) -> TestResult<()> {
        let response = self
            .signal_request(run, decision)
            .header("x-archway-org-id", &self.org_id)
            .send()
            .await?;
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

#[workflow]
#[derive(Default)]
struct MutatedFlowRunV2 {}

#[workflow_methods]
impl MutatedFlowRunV2 {
    #[run(name = "FlowRunV2")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, _input: Value) -> WorkflowResult<Value> {
        ctx.timer(Duration::from_secs(1)).await;
        Ok(Value::Null)
    }
}

async fn replay(worker: &WorkerHandle, approved: &Run, rejected: &Run) -> TestResult<()> {
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .register_workflow::<flows_worker::workflow::FlowRunV2>()?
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
        assert!(events.iter().any(|event| matches!(
            &event.attributes, Some(Attributes::TimerStartedEventAttributes(timer))
            if timer.start_to_fire_timeout.as_ref().is_some_and(|ttl| ttl.seconds == 86400)
        )));
        if run.workflow_id == approved.workflow_id {
            assert!(events.iter().any(|e| matches!(&e.attributes,
                Some(Attributes::ActivityTaskScheduledEventAttributes(task))
                    if task.activity_type.as_ref().unwrap().name == "connect.invoke_tool_with_meta")));
            let signals = events
                .iter()
                .filter(|event| {
                    matches!(
                        event.attributes,
                        Some(Attributes::WorkflowExecutionSignaledEventAttributes(_))
                    )
                })
                .count();
            assert_eq!(signals, 4);
        }
        for event in &events {
            let bytes = prost::Message::encode_to_vec(event);
            assert!(
                !bytes.windows(7).any(|window| window == b"war_v1."),
                "warrant in Temporal history"
            );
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
                            .starts_with("sha256:")
                    );
                }
                "connect.invoke_tool" | "connect.invoke_tool_with_meta" => {
                    assert_eq!(policy.maximum_attempts, 3);
                    assert!(
                        policy
                            .non_retryable_error_types
                            .iter()
                            .any(|t| t == "SCHEMA_HASH_MISMATCH")
                    );
                    assert!(input.get("warrant").is_none());
                }
                "control_plane.record_step" | "control_plane.record_steps_batch" => {
                    panic!("step telemetry must use a local activity")
                }
                _ => {}
            }
        }
        replayer.replay_workflow(History { events }.into()).await?;
    }
    let mutated = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<MutatedFlowRun>()?
            .register_workflow::<MutatedFlowRunV2>()?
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
    flow: &Value,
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
    assert_eq!(
        ledger.completion(&action).body["outcome"].as_str(),
        Some("failed")
    );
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

    let mut routed = flow.clone();
    node(&mut routed, "hold_order_and_note")["onError"] = json!({"strategy":"route"});
    routed["nodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"recover","type":"noop"}));
    routed["edges"]
        .as_array_mut()
        .unwrap()
        .push(json!({"from":"hold_order_and_note","port":"error","to":"recover"}));
    h.services.apply(&routed)?;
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
    assert_eq!(step["error_summary"], "GOVERNED_OUTCOME_UNKNOWN");
    assert_eq!(step["ledger_receipt_id"], ledger.completion(&action).id);
    assert!(!h.steps(&ambiguous).await?.contains_key("recover"));
    assert_eq!(
        ledger.completion(&action).body["outcome"].as_str(),
        Some("unknown")
    );
    assert_eq!(connect.count(WRITE), 2);
    assert_eq!(connect.keys(WRITE)[1], (Some(action.clone()), Some(action)));
    connect.fail_after_send(WRITE, false);
    h.services.apply(flow)?;
    Ok(())
}

fn node<'a>(flow: &'a mut Value, id: &str) -> &'a mut Value {
    flow["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == id)
        .unwrap()
}

async fn warrant_regressions(
    h: &Harness,
    worker: &WorkerHandle,
    connect: &Connect,
    ledger: &Ledger,
    flow: &Value,
) -> TestResult<()> {
    let writes = connect.count(WRITE);
    let wrong_org = h.start("evt_wrong_org").await?;
    let action = h.pending(worker, &wrong_org).await?;
    h.signal(&wrong_org, &ledger.approve_for_org(&action, "other"))
        .await?;
    let step = h.failed(worker, &wrong_org, "approve_hold").await?;
    assert_eq!(step["error_summary"], "WARRANT_ORG_MISMATCH");
    assert_eq!(ledger.verifications(&action), 0);

    for refuse_completion in [false, true] {
        let revoked = h.start(&format!("evt_revoked_{refuse_completion}")).await?;
        let action = h.pending(worker, &revoked).await?;
        ledger.reject_recheck(&action, refuse_completion);
        h.signal(&revoked, &ledger.approve(&action)).await?;
        let step = h.failed(worker, &revoked, "hold_order_and_note").await?;
        assert_eq!(step["error_summary"], "WARRANT_INVALID");
        assert_eq!(ledger.verifications(&action), 2);
        assert_eq!(ledger.attempts(&action), 1);
        if refuse_completion {
            assert!(step["ledger_receipt_id"].is_null());
        } else {
            let receipt = ledger.completion(&action);
            assert_eq!(step["ledger_receipt_id"], receipt.id);
            assert_eq!(receipt.body["outcome"], "failed");
            assert_eq!(receipt.body["errorCode"], "WARRANT_INVALID");
        }
        assert_eq!(connect.count(WRITE), writes);
    }

    let pins = connect.pins().await;
    for (field, value) in [
        ("governedTool", None),
        ("governedSchemaHash", None),
        ("governedArgs", None),
        ("tool", Some(json!(NOTIFY))),
        (
            "schemaHash",
            Some(json!(format!("sha256:{}", "0".repeat(64)))),
        ),
        ("args", Some(json!({"orderId":"other"}))),
    ] {
        let mut altered = flow.clone();
        match (field, value) {
            ("tool", Some(value)) => {
                let target = node(&mut altered, "hold_order_and_note");
                target["tool"] = value;
                target["schemaHash"] = json!(pins[NOTIFY]);
            }
            ("schemaHash", Some(value)) => {
                node(&mut altered, "approve_hold")["governedSchemaHash"] = value;
            }
            (field, Some(value)) => {
                node(&mut altered, "hold_order_and_note")[field] = value;
            }
            (field, None) => {
                node(&mut altered, "approve_hold")
                    .as_object_mut()
                    .unwrap()
                    .remove(field)
                    .unwrap();
            }
        }
        h.services.apply(&altered)?;
        let run = h.start(&format!("evt_mismatch_{field}")).await?;
        let action = h.pending(worker, &run).await?;
        h.signal(&run, &ledger.approve(&action)).await?;
        let step = h.failed(worker, &run, "hold_order_and_note").await?;
        assert_eq!(step["error_summary"], "WARRANT_BINDING_MISMATCH", "{field}");
        assert_eq!(ledger.verifications(&action), 0);
        assert_eq!(connect.count(WRITE), writes);
        assert_eq!(connect.count(NOTIFY), 1);
    }
    let mut bound = flow.clone();
    let approval = node(&mut bound, "approve_hold").as_object_mut().unwrap();
    for (field, alias) in [
        ("governedTool", "_governed_tool"),
        ("governedSchemaHash", "schemaHash"),
        ("governedArgs", "governedArgs"),
    ] {
        let value = approval.remove(field).unwrap();
        approval["input"][alias] = value;
    }
    h.services.apply(&bound)?;
    let run = h.start("evt_matching_binding").await?;
    let action = h.pending(worker, &run).await?;
    h.signal(&run, &ledger.approve(&action)).await?;
    h.succeeded(worker, &run, "approved", &action).await?;
    assert_eq!(connect.count(WRITE), writes + 1);

    let mut twice = flow.clone();
    let mut second = node(&mut twice, "hold_order_and_note").clone();
    second["id"] = json!("reuse");
    twice["nodes"].as_array_mut().unwrap().push(second);
    twice["edges"]
        .as_array_mut()
        .unwrap()
        .push(json!({"from":"hold_order_and_note","port":"out","to":"reuse"}));
    h.services.apply(&twice)?;
    let run = h.start("evt_reused_warrant").await?;
    let action = h.pending(worker, &run).await?;
    h.signal(&run, &ledger.approve(&action)).await?;
    let step = h.failed(worker, &run, "reuse").await?;
    assert_eq!(step["error_summary"], "WARRANT_ALREADY_CONSUMED");
    let steps = h.steps(&run).await?;
    assert_eq!(steps["hold_order_and_note"]["status"], "succeeded");
    assert_eq!(connect.count(WRITE), writes + 2);
    assert_eq!(ledger.verifications(&action), 2);
    let writes_received = connect.args(WRITE);
    assert!(
        !writes_received
            .last()
            .unwrap()
            .to_string()
            .contains("war_v1.")
    );

    let mut standalone = flow.clone();
    let approval = node(&mut standalone, "approve_hold")
        .as_object_mut()
        .unwrap();
    for field in ["governedTool", "governedSchemaHash", "governedArgs"] {
        approval.remove(field).unwrap();
    }
    let mut read = node(&mut standalone, "fetch_order_context").clone();
    read["id"] = json!("hold_order_and_note");
    read["args"]["privateValue"] = json!({"$expr":"steps.approve_hold.output.warrant.token"});
    read["args"]["publicValue"] = json!({"$expr":"steps.approve_hold.output.warrant"});
    *node(&mut standalone, "hold_order_and_note") = read;
    h.services.apply(&standalone)?;
    let run = h.start("evt_standalone_approval").await?;
    let action = h.pending(worker, &run).await?;
    h.signal(&run, &ledger.approve(&action)).await?;
    h.succeeded(worker, &run, "approved", &action).await?;
    assert_eq!(connect.count(WRITE), writes + 2);
    let calls = connect.args(READ);
    let received = calls.last().unwrap();
    assert_eq!(received.get("privateValue"), Some(&Value::Null));
    let public = &received["publicValue"];
    assert_eq!(public["actionId"], action);
    assert_eq!(public.as_object().unwrap().len(), 8);
    assert!(public.get("token").is_none());
    assert!(!received.to_string().contains("war_v1."));
    h.services.apply(flow)?;
    eprintln!(
        "Single-use approval, tenant and payload binding, token isolation and revocation verified"
    );
    Ok(())
}

async fn interruption_recovery(
    h: &Harness,
    worker: &WorkerHandle,
    ledger: &Ledger,
    connect: &Connect,
) -> TestResult<()> {
    let writes = connect.count(WRITE);
    let cancelled = h.start("evt_cancel_mid_send").await?;
    let action = h.pending(worker, &cancelled).await?;
    let (started, resume) = connect.pause_next(WRITE);
    h.signal(&cancelled, &ledger.approve(&action)).await?;
    timeout(WAIT, started).await??;
    let workflow = cancelled.handle(worker);
    workflow.cancel(Default::default()).await?;
    assert!(
        timeout(WAIT, workflow.get_result(Default::default()))
            .await?
            .is_err()
    );
    let steps = h.steps(&cancelled).await?;
    let step = &steps["hold_order_and_note"];
    assert_eq!(step["status"], "cancelled");
    let receipt = ledger.completion(&action);
    assert_eq!(receipt.body["outcome"], "unknown");
    assert_eq!(step["ledger_receipt_id"], receipt.id);
    let _ = resume.send(());

    let exhausted = h.start("evt_unconfirmed").await?;
    let action = h.pending(worker, &exhausted).await?;
    ledger.fail_completions(&action, 6);
    h.signal(&exhausted, &ledger.approve(&action)).await?;
    let step = h.failed(worker, &exhausted, "hold_order_and_note").await?;
    let receipt = ledger.completion(&action);
    assert_eq!(ledger.attempts(&action), 7);
    assert_eq!(receipt.body["outcome"], "unknown");
    assert_eq!(receipt.body["errorCode"], "LEDGER_COMPLETION_UNCONFIRMED");
    assert_eq!(step["error_summary"], "LEDGER_COMPLETION_UNCONFIRMED");
    assert_eq!(step["ledger_receipt_id"], receipt.id);
    assert_eq!(connect.count(WRITE), writes + 2);
    eprintln!("Cancellation during send and exhausted completion retries compensated");
    Ok(())
}

async fn timeout_compensation(
    h: &Harness,
    worker: &WorkerHandle,
    ledger: &Ledger,
    connect: &Connect,
) -> TestResult<()> {
    let run = h.start("evt_governed_timeout").await?;
    let action = h.pending(worker, &run).await?;
    connect.delay(WRITE, Duration::from_secs(3));
    h.signal(&run, &ledger.approve(&action)).await?;
    let step = h.failed(worker, &run, "hold_order_and_note").await?;
    connect.delay(WRITE, Duration::ZERO);
    assert_eq!(step["error_summary"], "GOVERNED_OUTCOME_UNKNOWN");
    assert_eq!(step["ledger_action_id"], action);
    let receipt = ledger.completion(&action);
    assert_eq!(receipt.body["outcome"], "unknown");
    assert_eq!(receipt.body["errorCode"], "ACTIVITY_FAILED");
    assert_eq!(step["ledger_receipt_id"], receipt.id);

    let events = run
        .handle(worker)
        .fetch_history(Default::default())
        .into_events()
        .await?;
    let mut governed = None;
    let mut timed_out = false;
    let mut compensated = false;
    for event in &events {
        match &event.attributes {
            Some(Attributes::ActivityTaskScheduledEventAttributes(task)) => {
                let name = task.activity_type.as_ref().unwrap().name.as_str();
                if name == "ledger.execute_governed_tool" {
                    assert_eq!(task.start_to_close_timeout.as_ref().unwrap().seconds, 1);
                    governed = Some(event.event_id);
                }
                if name == "ledger.complete_action" {
                    assert!(timed_out);
                    assert_eq!(task.retry_policy.as_ref().unwrap().maximum_attempts, 5);
                    let input: Value =
                        serde_json::from_slice(&task.input.as_ref().unwrap().payloads[0].data)?;
                    assert_eq!(input["action_id"], action);
                    assert_eq!(input["outcome"], "unknown");
                    compensated = true;
                }
            }
            Some(Attributes::ActivityTaskTimedOutEventAttributes(t)) => {
                assert_eq!(Some(t.scheduled_event_id), governed);
                let Some(FailureInfo::TimeoutFailureInfo(info)) =
                    t.failure.as_ref().and_then(|f| f.failure_info.as_ref())
                else {
                    panic!("expected a Temporal timeout");
                };
                assert_eq!(info.timeout_type(), TimeoutType::StartToClose);
                timed_out = true;
            }
            _ => {}
        }
    }
    assert!(compensated);
    eprintln!("StartToClose timeout compensated with an unknown outcome and receipt");
    Ok(())
}

async fn approval_exits(
    h: &Harness,
    config: WorkerConfig,
    ledger: &Ledger,
    connect: &Connect,
    mut flow: Value,
) -> TestResult<()> {
    let worker = start_worker_and_bridge(WorkerConfig {
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(1),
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

    *node(&mut flow, "notify_declined") = json!({"id":"notify_declined","type":"noop"});
    node(&mut flow, "hold_order_and_note")["onError"] = json!({"strategy":"continue"});
    h.services.apply(&flow)?;
    let polled = h.start("evt_order_008").await?;
    let action = h.pending(&worker, &polled).await?;
    ledger.reject(&action);
    let steps = h.succeeded(&worker, &polled, "rejected", &action).await?;
    assert!(steps.contains_key("notify_declined"));
    timeout_compensation(h, &worker, ledger, connect).await?;
    node(&mut flow, "approve_hold")["expiresInSec"] = json!(1);
    h.services.apply(&flow)?;
    let expired = h.start("evt_order_009").await?;
    let workflow = expired.handle(&worker);
    timeout(WAIT, workflow.get_result(Default::default())).await??;
    let steps = h.steps(&expired).await?;
    assert_eq!(steps["approve_hold"]["output_json"]["decision"], "expired");
    let expired_id = steps["approve_hold"]["ledger_action_id"].as_str().unwrap();
    assert_eq!(ledger.ttl(expired_id), Some(1));
    let history = workflow
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(history.iter().any(|event| matches!(
        &event.attributes, Some(Attributes::TimerStartedEventAttributes(timer))
        if timer.start_to_fire_timeout.as_ref().is_some_and(|ttl| ttl.seconds == 1)
    )));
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
    let connect = Connect::start(&org).await;
    let ledger = Ledger::new(&org, LEDGER_TOKEN);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let ledger_url = format!("http://{}", listener.local_addr()?);
    let ledger_client = ActionLedgerClient::new(&ledger_url, LEDGER_TOKEN)?;
    let router = ledger.router();
    let ledger_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = WorkerConfig {
        services: WorkerServices::default(),
        temporal_address: services.temporal_address.clone(),
        namespace: "default".into(),
        task_queue: format!("phase0-{org}"),
        bridge_secret: BRIDGE_SECRET.into(),
        control_plane_url: services.api_url.clone(),
        internal_secret: INTERNAL_SECRET.into(),
        connect_resolver: Some(ConnectEndpointResolver::new().with_binding(
            &org,
            "store-primary",
            ConnectEndpoint {
                url: connect.url.clone(),
                bearer: connect::BEARER.into(),
            },
        )),
        connect_url: String::new(),
        connect_token: String::new(),
        activity_timeout_sec: None,
        ledger_url,
        ledger_token: LEDGER_TOKEN.into(),
        bind: services.bridge,
        poll_interval_sec: None,
    };
    let h = Harness {
        services,
        http: Client::builder().timeout(WAIT).build()?,
        org_id: org.clone(),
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
        if let Some(tool) = node["governedTool"].as_str() {
            node["governedSchemaHash"] = pins[tool].clone().into();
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
    assert_eq!(ledger.ttl(&action), Some(86400));
    let mut decision = ledger.approve(&action);
    let missing = h.signal_request(&approved, &decision).send().await?;
    assert_eq!(missing.status(), 400);
    let wrong_header = h
        .signal_request(&approved, &decision)
        .header("x-archway-org-id", "other")
        .send()
        .await?;
    assert_eq!(wrong_header.status(), 403);
    decision["orgId"] = json!("other");
    let refused = h.signal_request(&approved, &decision).send().await?;
    assert_eq!(refused.status(), 403);
    decision["orgId"] = json!(&org);
    let conflict = h
        .signal_request(&approved, &decision)
        .header("x-archway-org-id", "other")
        .send()
        .await?;
    assert_eq!(conflict.status(), 403);
    assert_eq!(h.get(&approved, "").await?["status"], "waiting_approval");
    let (started, resume) = connect.pause_next(WRITE);
    connect.reply_once(
        WRITE,
        json!({"added":true,"ticket":"Example header: Bearer test-1234"}),
    );
    ledger.fail_completions(&action, 2);
    tokio::try_join!(
        h.signal(&approved, &decision),
        h.signal(&approved, &decision)
    )?;
    timeout(WAIT, started).await??;
    let body_only = h.signal_request(&approved, &decision).send().await?;
    assert_eq!(body_only.status(), 200);
    resume.send(()).unwrap();
    let steps = h.succeeded(&worker, &approved, "approved", &action).await?;
    assert_eq!(steps["hold_order_and_note"]["ledger_action_id"], action);
    assert_eq!(
        steps["hold_order_and_note"]["output_json"],
        json!({"added":true, "ticket":null})
    );
    assert_eq!(ledger.attempts(&action), 3);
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
    assert_eq!(
        ledger.completion(&action).body["outcome"].as_str(),
        Some("succeeded")
    );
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

    failures(&h, &worker, &connect, &ledger, &ledger_client, &flow).await?;
    interruption_recovery(&h, &worker, &ledger, &connect).await?;
    warrant_regressions(&h, &worker, &connect, &ledger, &flow).await?;
    timeout(WAIT, worker.shutdown()).await??;
    let writes = connect.count(WRITE);
    approval_exits(&h, config, &ledger, &connect, flow).await?;
    assert_eq!(connect.count(NOTIFY), 1);
    assert_eq!(connect.count(WRITE), writes + 1);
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
