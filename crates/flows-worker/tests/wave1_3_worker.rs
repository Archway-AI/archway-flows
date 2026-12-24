#[allow(dead_code)]
#[path = "support/connect.rs"]
mod connect;
#[allow(dead_code)]
#[path = "wave1_1_control_flow/harness.rs"]
mod harness;
#[path = "wave1_3_worker/http_data.rs"]
mod http_data;
#[allow(dead_code)]
#[path = "support/ledger.rs"]
mod ledger;
#[path = "wave1_3_worker/schedules.rs"]
mod schedules;

use std::{sync::Arc, time::Duration};

use flows_data::LocalDiskBlobStore;
use flows_worker::{bridge::WorkerServices, workflow::FlowRun};
use harness::{Harness, ORG, Result as TestResult, Run};
use reqwest::StatusCode;
use serde_json::{Value, json};
use temporalio_client::{WorkflowExecutionStatus, errors::WorkflowGetResultError};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use tokio::time::{sleep, timeout};

const READ: &str = "shopify_getOrder";
const WRITE: &str = "gorgias_addInternalNote";
const DEADLINE: Duration = Duration::from_secs(10);

fn flow(nodes: Value) -> Value {
    let mut from = json!("start");
    let mut edges = Vec::new();
    for node in nodes.as_array().unwrap() {
        edges.push(json!({"from":from, "port":"out", "to":node["id"]}));
        from = node["id"].clone();
    }
    json!({
        "schema":"archway.flows.definition.v1", "slug":"wave-test", "title":"Worker integration",
        "tenant":{"connectProfileSlug":"store-primary"}, "trigger":{"type":"manual","id":"start"},
        "nodes":nodes, "edges":edges,
    })
}

fn start_request(id: &str, definition: Value, event: Value) -> Value {
    json!({
        "workflowId":id, "orgId":ORG, "flowSlug":definition["slug"],
        "flowVersionId":"v1", "runRecordId":id, "definition":definition, "event":event,
    })
}

fn terminal(h: &Harness, id: &str) -> Value {
    h.records
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|record| record["run_id"] == id)
        .unwrap_or_else(|| panic!("missing step record for {id}"))
        .clone()
}

async fn failed(h: &Harness, id: &str, code: &str) -> TestResult<()> {
    let handle = h.handle(id);
    let result = timeout(DEADLINE, handle.get_result(Default::default())).await?;
    let Err(WorkflowGetResultError::Failed(error)) = result else {
        panic!("{id} did not fail as expected: {result:?}");
    };
    assert_eq!(error.failure().message, code, "{id}");
    let record = terminal(h, id);
    assert_eq!(record["run_status"], "failed", "{id}");
    assert_eq!(record["error_summary"], code, "{id}");
    h.replay
        .replay_workflow(handle.fetch_history(Default::default()))
        .await?;
    Ok(())
}

fn assert_no_retry(run: &Run, name: &str) {
    let attempts: Vec<_> = run
        .history
        .events()
        .iter()
        .filter_map(|event| match &event.attributes {
            Some(Attributes::ActivityTaskScheduledEventAttributes(task))
                if task.activity_type.as_ref()?.name == name =>
            {
                Some(task.retry_policy.as_ref().unwrap().maximum_attempts)
            }
            _ => None,
        })
        .collect();
    assert_eq!(attempts, [1], "{name}");
}

async fn batched_inline_data(h: &Harness, store: &dyn flows_data::BlobStore) -> TestResult<()> {
    let mut nodes: Vec<_> = (0..16)
        .map(|i| json!({"id":format!("pass{i}"),"type":"noop"}))
        .collect();
    nodes.push(
        json!({"id":"expand","type":"split_out","input":{"$expr":"trigger"},
        "path":"items","includeParentFields":["text"]}),
    );
    nodes.push(json!({"id":"done","type":"noop"}));
    let run = h
        .run(
            "inline-batches",
            flow(Value::Array(nodes)),
            json!({"items":[1,2,3,4], "text":"x".repeat(17_000)}),
        )
        .await?;
    assert_eq!(run.records.len(), 18);
    for (i, record) in run.records.iter().take(16).enumerate() {
        assert_eq!(record["node_id"], format!("pass{i}"));
    }
    let blob = &run.step("expand")["output_json"];
    assert!(blob.get("$blobRef").is_some());
    let rows = flows_data::hydrate_if_ref(store, ORG, blob.clone()).await?;
    assert_eq!(rows[3]["item"], 4);
    assert_eq!(rows[3]["text"], "x".repeat(17_000));
    assert_eq!(
        run.local_activities()?,
        [
            "control_plane.record_steps_batch",
            "blob.externalize",
            "control_plane.record_steps_batch"
        ]
    );
    Ok(())
}

async fn consent(h: &Harness) -> TestResult<()> {
    for strategy in ["continue", "route"] {
        let id = format!("withdraw-{strategy}");
        let mut definition = flow(json!([
            {"type":"wait","id":"pending","durationSec":300,"onError":{"strategy":strategy}},
            {"type":"connect_tool","id":"write","tool":WRITE,"schemaHash":h.pins[WRITE],
             "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"trigger.id"}}
        ]));
        definition["tenant"]["consentPolicy"] = json!({"cancelOnWithdrawal":true});
        if strategy == "route" {
            definition["edges"]
                .as_array_mut()
                .unwrap()
                .push(json!({"from":"pending","port":"error","to":"write"}));
        }
        let mut request = start_request(
            &id,
            definition,
            json!({
                "id":id,"payload":{"anonymousId":"person-a"}
            }),
        );
        if strategy == "route" {
            request["personKey"] = json!(" person-a ");
            request["event"]["personKey"] = json!("person-b");
        }
        h.signed("/workflows/start", request)
            .send()
            .await?
            .error_for_status()?;
        let handle = h.handle(&id);
        timeout(DEADLINE, async {
            loop {
                let events = handle
                    .fetch_history(Default::default())
                    .into_events()
                    .await?;
                if events.iter().any(|e| {
                    matches!(
                        e.attributes,
                        Some(Attributes::TimerStartedEventAttributes(_))
                    )
                }) {
                    return TestResult::Ok(());
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await??;
        let path = format!("/workflows/{id}/signal/consent-withdrawal");
        for (org, person, expected) in [
            ("other", "person-a", StatusCode::FORBIDDEN),
            (ORG, " ", StatusCode::BAD_REQUEST),
            (ORG, "person-b", StatusCode::OK),
        ] {
            let response = h
                .signed(&path, json!({"orgId":org,"personKey":person}))
                .send()
                .await?;
            assert_eq!(response.status(), expected);
        }
        assert_eq!(
            handle
                .query(FlowRun::org_id, (), Default::default())
                .await?
                .as_deref(),
            Some(ORG)
        );
        assert_eq!(
            handle.describe(Default::default()).await?.status(),
            WorkflowExecutionStatus::Running
        );
        h.signed(
            &path,
            json!({"orgId":ORG,"personKey":"person-a","eventId":"withdrawal"}),
        )
        .send()
        .await?
        .error_for_status()?;
        let result = timeout(
            Duration::from_secs(5),
            handle.get_result(Default::default()),
        )
        .await??;
        assert_eq!(
            result,
            json!({"status":"cancelled","error":{"code":"CONSENT_WITHDRAWN"},"output":null})
        );
        let record = terminal(h, &id);
        assert_eq!(record["status"], "cancelled");
        assert_eq!(record["run_status"], "cancelled");
        assert_eq!(record["error_summary"], "CONSENT_WITHDRAWN");
        assert_eq!(h.connect.count(WRITE), 0);
        let events = handle
            .fetch_history(Default::default())
            .into_events()
            .await?;
        assert!(events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerCanceledEventAttributes(_))
        )));
        h.replay
            .replay_workflow(handle.fetch_history(Default::default()))
            .await?;
    }
    Ok(())
}

async fn webhooks(h: &Harness) -> TestResult<()> {
    let path = "/workflows/start-sync";
    let id = "early-response";
    let definition = flow(json!([
        {"id":"first","type":"respond_to_webhook","status":{"$expr":"trigger.status"},
         "headers":{"X-Run":{"$expr":"trigger.id"}},"body":{"accepted":true}},
        {"id":"second","type":"respond_to_webhook","status":202,"body":"ignored"},
        {"id":"later","type":"wait","durationSec":2},
        {"id":"done","type":"transform","output":"finished"}
    ]));
    let request = start_request(id, definition, json!({"id":"test","status":201}));
    let response: Value = h
        .signed(path, request.clone())
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let expected = json!({"status":201,"headers":{"X-Run":"test"},"body":{"accepted":true}});
    assert_eq!(response["workflowId"], id);
    assert_eq!(response["alreadyExists"], false);
    assert_eq!(response["response"], expected);
    assert_eq!(response["runStatus"], "running");
    let handle = h.handle(id);
    let description = handle.describe(Default::default()).await?;
    assert_eq!(response["runId"], description.run_id());
    assert_eq!(description.status(), WorkflowExecutionStatus::Running);
    for route in ["/workflows/start", path] {
        let mut foreign = request.clone();
        foreign["orgId"] = json!("other");
        let denied = h.signed(route, foreign).send().await?;
        assert_eq!(denied.status(), StatusCode::FORBIDDEN, "{route}");
        assert!(!denied.text().await?.contains(description.run_id()));
    }
    let duplicate: Value = h
        .signed("/workflows/start", request)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(duplicate["alreadyExists"], true);
    assert_eq!(duplicate["runId"], description.run_id());
    let run = h.finish(id).await?;
    assert_eq!(run.output, "finished");
    assert_eq!(run.step("first")["output_json"]["responded"], true);
    assert_eq!(run.step("second")["output_json"]["responded"], false);
    let first = handle
        .query(FlowRun::webhook_response, (), Default::default())
        .await?;
    assert_eq!(json!(first), expected);

    let bad = "blocked-trigger";
    let definition = flow(json!([
        {"id":"respond","type":"respond_to_webhook","body":{"$expr":"trigger.payload"}}
    ]));
    let request = start_request(
        bad,
        definition,
        json!({"payload":{"Authorization":"synthetic"}}),
    );
    assert_eq!(
        h.signed(path, request).send().await?.status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert!(matches!(
        h.handle(bad).get_result(Default::default()).await,
        Err(WorkflowGetResultError::NotFound(_))
    ));

    let bad = "blocked-response";
    let definition = flow(json!([
        {"id":"respond","type":"respond_to_webhook","body":{"$expr":"concat(trigger.prefix, trigger.suffix)"}}
    ]));
    let request = start_request(
        bad,
        definition,
        json!({"prefix":"Bea","suffix":"rer abcdefghijklmnop12345678"}),
    );
    assert_eq!(
        h.signed(path, request).send().await?.status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    failed(h, bad, "RAW_SECRET_IN_RESPONSE").await?;
    assert_eq!(
        h.handle(bad)
            .query(FlowRun::webhook_response, (), Default::default())
            .await?,
        None
    );

    let fallback = "response-fallback";
    let request = start_request(
        fallback,
        flow(json!([
            {"id":"done","type":"transform","output":{"ok":true}}
        ])),
        json!({}),
    );
    let response: Value = h
        .signed(path, request)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(
        response["response"],
        json!({"status":200,"headers":{},"body":{"ok":true}})
    );
    h.finish(fallback).await?;

    let slow = "slow-response";
    let mut request = start_request(
        slow,
        flow(json!([
            {"id":"later","type":"wait","durationSec":1},
            {"id":"respond","type":"respond_to_webhook","body":"after timeout"}
        ])),
        json!({}),
    );
    request["timeoutMs"] = json!(0);
    assert_eq!(
        h.signed(path, request.clone()).send().await?.status(),
        StatusCode::BAD_REQUEST
    );
    request["timeoutMs"] = json!(40);
    assert_eq!(
        h.signed(path, request).send().await?.status(),
        StatusCode::GATEWAY_TIMEOUT
    );
    assert_eq!(h.finish(slow).await?.output["body"], "after timeout");
    Ok(())
}

async fn replay_steps(h: &Harness) -> TestResult<()> {
    let definition = flow(json!([
        {"type":"connect_tool","id":"read_step","tool":READ,"schemaHash":h.pins[READ],
         "sideEffects":"none","args":{"orderId":"should-not-be-read"}},
        {"type":"connect_tool","id":"write_step","tool":WRITE,"schemaHash":h.pins[WRITE],
         "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"steps.read_step.output.key"},
         "args":{"orderId":{"$expr":"steps.read_step.output.orderId"}},
         "retry":{"maxAttempts":5},"onError":{"strategy":"continue"}}
    ]));
    let seed = json!({"orderId":"from-seed","key":"dedupe-key"});
    let path = "/workflows/start";
    for (id, start, code) in [
        (
            "refused-write",
            "write_step",
            "REPLAY_NON_IDEMPOTENT_REFUSED",
        ),
        ("refused-read", "read_step", "REPLAY_NON_IDEMPOTENT_REFUSED"),
        ("refused-unknown", "unknown", "INVALID_REPLAY"),
    ] {
        let mut request = start_request(id, definition.clone(), json!({}));
        request["replay"] = json!({"startFromNodeId":start,"seededSteps":{"read_step":seed},"overrideNonIdempotent":false});
        h.signed(path, request).send().await?.error_for_status()?;
        failed(h, id, code).await?;
        assert_eq!(h.connect.count(READ), 0);
        assert_eq!(h.connect.count(WRITE), 0);
    }

    let nested = flow(json!([
        definition["nodes"][0],
        {"id":"each","type":"for_each","items":[1],"body":[definition["nodes"][1]]}
    ]));
    let mut request = start_request("refused-loop", nested, json!({}));
    request["replay"] = json!({"startFromNodeId":"read_step"});
    h.signed(path, request).send().await?.error_for_status()?;
    failed(h, "refused-loop", "REPLAY_NON_IDEMPOTENT_REFUSED").await?;
    assert_eq!(h.connect.count(READ), 0);
    assert_eq!(h.connect.count(WRITE), 0);

    let id = "permitted-write";
    let mut request = start_request(id, definition, json!({}));
    request["replay"] = json!({
        "startFromNodeId":"write_step","seededSteps":{"read_step":seed},
        "overrideNonIdempotent":true
    });
    h.signed(path, request).send().await?.error_for_status()?;
    let run = h.finish(id).await?;
    assert_eq!(run.output, json!({"added":true}));
    assert_eq!(run.records.len(), 1);
    assert_eq!(run.step("write_step")["replayed"], true);
    assert_eq!(run.step("write_step")["replay_start_node_id"], "write_step");
    assert_no_retry(&run, "connect.invoke_tool");
    assert_eq!(h.connect.count(READ), 0);
    assert_eq!(h.connect.count(WRITE), 1);
    assert_eq!(h.connect.args(WRITE), [json!({"orderId":"from-seed"})]);
    assert_eq!(
        h.connect.keys(WRITE),
        [(Some("dedupe-key".into()), Some("dedupe-key".into()))]
    );
    Ok(())
}

async fn blob_consumers(h: &Harness, blobs: &dyn flows_data::BlobStore) -> TestResult<()> {
    let rows: Vec<Value> = (0..40)
        .map(|i| json!({"id": format!("item-{i}"), "pad": "x".repeat(2000)}))
        .collect();
    assert!(serde_json::to_vec(&rows)?.len() > 65_536);

    let loop_flow = json!({
        "schema":"archway.flows.definition.v1","slug":"wave-test","title":"Blob ForEach",
        "tenant":{"connectProfileSlug":"store-primary"},"trigger":{"type":"manual","id":"start"},
        "nodes":[
            {"id":"big","type":"transform","output":{"$expr":"trigger.rows"}},
            {"id":"each","type":"for_each","items":{"$expr":"steps.big.output"},"batchSize":10,"maxConcurrency":4,
             "body":[{"id":"pick","type":"transform","output":{"id":{"$expr":"loop.item.id"}}}]},
            {"id":"done","type":"transform","output":{"count":{"$expr":"steps.each.output.count"}}}
        ],
        "edges":[
            {"from":"start","port":"out","to":"big"},
            {"from":"big","port":"out","to":"each"},
            {"from":"each","port":"after_loop","to":"done"}
        ]
    });
    h.signed(
        "/workflows/start",
        start_request("blob-foreach", loop_flow, json!({"rows": rows})),
    )
    .send()
    .await?
    .error_for_status()?;
    let loop_run = h.finish("blob-foreach").await?;
    assert_eq!(loop_run.output, json!({"count": 40}));

    let left_rows: Vec<Value> = (0..20)
        .map(|i| json!({"id": format!("k-{i}"), "left": "l".repeat(3600)}))
        .collect();
    let right_rows: Vec<Value> = (0..20)
        .map(|i| json!({"id": format!("k-{i}"), "right": "r".repeat(3600)}))
        .collect();
    let join_flow = json!({
        "schema":"archway.flows.definition.v1","slug":"wave-test","title":"Blob JoinByKey",
        "tenant":{"connectProfileSlug":"store-primary"},"trigger":{"type":"manual","id":"start"},
        "nodes":[
            {"id":"fork","type":"parallel","branches":["left","right"]},
            {"id":"left","type":"transform","output":{"$expr":"trigger.left"}},
            {"id":"right","type":"transform","output":{"$expr":"trigger.right"}},
            {"id":"join","type":"merge","mode":"join_by_key","joinKey":"id"}
        ],
        "edges":[
            {"from":"start","port":"out","to":"fork"},
            {"from":"fork","port":"left","to":"left"},
            {"from":"fork","port":"right","to":"right"},
            {"from":"left","port":"out","to":"join"},
            {"from":"right","port":"out","to":"join"}
        ]
    });
    h.signed(
        "/workflows/start",
        start_request(
            "blob-join",
            join_flow,
            json!({"left": left_rows, "right": right_rows}),
        ),
    )
    .send()
    .await?
    .error_for_status()?;
    let join_run = h.finish("blob-join").await?;
    assert!(join_run.output.get("$blobRef").is_some());
    let hydrated = flows_data::hydrate_if_ref(blobs, ORG, join_run.output).await?;
    assert_eq!(hydrated["mode"], "join_by_key");
    assert_eq!(hydrated["items"].as_array().map(Vec::len), Some(20));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wave1_3_worker() -> TestResult<()> {
    let mock = http_data::Mock::start().await?;
    let dir = tempfile::tempdir()?;
    let services = WorkerServices {
        http_client: mock.client()?,
        blob_store: Arc::new(LocalDiskBlobStore::new(dir.path())),
        ..WorkerServices::default()
    };
    let h = Harness::with_services(services.clone()).await?;
    batched_inline_data(&h, &*services.blob_store).await?;
    blob_consumers(&h, &*services.blob_store).await?;
    http_data::pipeline(&h, &mock, &*services.blob_store, dir.path()).await?;
    http_data::http(&h, &mock, &*services.blob_store).await?;
    consent(&h).await?;
    webhooks(&h).await?;
    schedules::sync_and_delete(&h).await?;
    replay_steps(&h).await?;
    h.shutdown().await
}
