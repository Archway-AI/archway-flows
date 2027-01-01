#[path = "support/connect.rs"]
mod connect;
#[path = "wave1_1_control_flow/harness.rs"]
mod harness;
#[path = "support/ledger.rs"]
mod ledger;
#[path = "support/ledger_policy.rs"]
mod ledger_policy;
#[path = "support/ledger_review.rs"]
mod ledger_review;

use std::time::{Duration, Instant};

use flows_worker::workflow::{ConnectionsEventSignal, FlowBatchChild, FlowRun};
use harness::{Harness, ORG, Result as TestResult};
use reqwest::StatusCode;
use serde_json::{Value, json};
use temporalio_client::WorkflowExecutionStatus;
use temporalio_common::protos::temporal::api::history::v1::{History, history_event::Attributes};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    WorkflowContext, WorkflowResult,
    workflow_replayer::{
        WorkflowReplayError, WorkflowReplayFailure, WorkflowReplayer, WorkflowReplayerOptions,
    },
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::time::{sleep, timeout};

const READ: &str = "shopify_getOrder";
const WRITE: &str = "gorgias_addInternalNote";

fn flow(nodes: Value, routes: &[(&str, &str, &str)]) -> Value {
    let mut edges = vec![json!({"from":"start", "port":"out", "to":nodes[0]["id"]})];
    edges.extend(
        routes
            .iter()
            .map(|(from, port, to)| json!({"from":from, "port":port, "to":to})),
    );
    json!({
        "schema":"archway.flows.definition.v1", "slug":"wave-test", "title":"Control flow",
        "tenant":{"connectProfileSlug":"store-primary"}, "trigger":{"type":"manual","id":"start"},
        "nodes":nodes, "edges":edges,
    })
}

async fn switch(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"pick","type":"switch","cases":[
                {"port":"one","condition":{"op":"eq","path":"trigger.primary","value":true}},
                {"port":"two","condition":{"$expr":"trigger.secondary"}}
            ]},
            {"id":"first","type":"transform","output":{"$expr":"steps.pick.output"}},
            {"id":"second","type":"transform","output":{"$expr":"steps.pick.output"}},
            {"id":"fallback","type":"transform","output":{"$expr":"steps.pick.output"}}
        ]),
        &[
            ("pick", "one", "first"),
            ("pick", "two", "second"),
            ("pick", "default", "fallback"),
        ],
    );
    for (primary, secondary, port, destination) in [
        (true, true, "one", "first"),
        (false, true, "two", "second"),
        (false, false, "default", "fallback"),
    ] {
        let event = json!({"primary":primary, "secondary":secondary});
        let run = h.run(destination, definition.clone(), event).await?;
        assert_eq!(run.output, json!({"port":port, "matched":port!="default"}));
        assert_eq!(run.records.len(), 2);
        assert_eq!(run.records[1]["node_id"], destination);
    }
    Ok(())
}

async fn wait_and_refresh(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"future","type":"wait","waitUntil":{"$expr":"trigger.at"}},
            {"id":"past","type":"wait","waitUntil":"2000-01-01T00:00:00Z"},
            {"id":"zero","type":"wait","durationSec":0},
            {"id":"query","type":"query","tool":READ,"schemaHash":h.pins[READ],
                "params":{"orderId":{"$expr":"trigger.orderId"}}},
            {"id":"check","type":"branch","condition":{"$expr":"trigger.active"}},
            {"id":"delay","type":"wait","durationSec":{"$expr":"trigger.seconds"}},
            {"id":"fresh","type":"refresh_entity","tool":READ,"schemaHash":h.pins[READ],
                "sideEffects":"none","args":{"orderId":{"$expr":"steps.query.output.orderId"}}},
            {"id":"check_again","type":"branch","condition":{"$expr":"trigger.active"}},
            {"id":"done","type":"transform","output":{"$expr":"steps.fresh.output"}}
        ]),
        &[
            ("future", "out", "past"),
            ("past", "out", "zero"),
            ("zero", "out", "query"),
            ("query", "out", "check"),
            ("check", "true", "delay"),
            ("delay", "out", "fresh"),
            ("fresh", "out", "check_again"),
            ("check_again", "true", "done"),
        ],
    );
    let at = (OffsetDateTime::now_utc() + Duration::from_secs(2)).format(&Rfc3339)?;
    let run = h
        .run(
            "refresh",
            definition,
            json!({
                "at":at, "seconds":1, "active":true, "orderId":"A1"
            }),
        )
        .await?;
    assert_eq!(run.output, json!({"orderId":"A1","found":true}));
    assert_eq!(run.step("query")["output_json"], run.output);
    assert_eq!(h.connect.args(READ), vec![json!({"orderId":"A1"}); 2]);
    assert_eq!(
        run.history
            .events()
            .iter()
            .filter(|e| matches!(e.attributes, Some(Attributes::TimerFiredEventAttributes(_))))
            .count(),
        2
    );
    assert_eq!(
        run.history
            .events()
            .iter()
            .filter(|e| matches!(
                e.attributes,
                Some(Attributes::TimerStartedEventAttributes(_))
            ))
            .count(),
        2
    );
    Ok(())
}

async fn wait_for_timer(h: &Harness, id: &str) -> TestResult<()> {
    wait_for_event(h, id, |event| {
        matches!(event, Attributes::TimerStartedEventAttributes(_))
    })
    .await
}

async fn wait_for_event(
    h: &Harness,
    id: &str,
    matches: impl Fn(&Attributes) -> bool,
) -> TestResult<()> {
    let handle = h.handle(id);
    timeout(Duration::from_secs(5), async {
        loop {
            let events = handle
                .fetch_history(Default::default())
                .into_events()
                .await?;
            if events
                .iter()
                .filter_map(|e| e.attributes.as_ref())
                .any(&matches)
            {
                return TestResult::Ok(());
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await?
}

async fn cancellation_is_terminal(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"wait","type":"wait","durationSec":30,"onError":{"strategy":"continue"}},
            {"id":"wrong","type":"stop_and_error"}
        ]),
        &[("wait", "out", "wrong")],
    );
    h.start("cancel", definition, json!({}), json!({})).await?;
    wait_for_timer(h, "cancel").await?;
    let handle = h.handle("cancel");
    handle.cancel(Default::default()).await?;
    assert!(
        timeout(
            Duration::from_secs(5),
            handle.get_result(Default::default())
        )
        .await?
        .is_err()
    );
    assert_eq!(
        handle.describe(Default::default()).await?.status(),
        WorkflowExecutionStatus::Canceled
    );
    h.replay
        .replay_workflow(handle.fetch_history(Default::default()))
        .await?;
    Ok(())
}

fn hold(timeout_sec: u64) -> Value {
    flow(
        json!([
            {"id":"hold","type":"hold_until","timeoutSec":timeout_sec,
                "eventName":{"$expr":"trigger.eventName"},"correlationKey":{"$expr":"trigger.id"},
                "filter":{"op":"and","children":[
                    {"op":"eq","path":"payload.paid","value":true},
                    {"op":"eq","path":"paid","value":true},
                    {"op":"exists","path":"event_name","value":true},
                    {"op":"exists","path":"correlationKey","value":true}
                ]}},
            {"id":"hit","type":"transform","output":{"$expr":"steps.hold.output"}},
            {"id":"miss","type":"transform","output":{"$expr":"steps.hold.output"}}
        ]),
        &[("hold", "matched", "hit"), ("hold", "timeout", "miss")],
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worker_restart_resumes_a_hold_without_repeating_a_completed_write() -> TestResult<()> {
    let h = Harness::new().await?;
    let id = "resume-after-write";
    let definition = flow(
        json!([
            {"id":"note","type":"connect_tool","tool":WRITE,"schemaHash":h.pins[WRITE],
                "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"trigger.id"}},
            {"id":"hold","type":"hold_until","timeoutSec":60,
                "eventName":"settled","correlationKey":{"$expr":"trigger.id"}},
            {"id":"hit","type":"transform","output":{"$expr":"steps.note.output"}},
            {"id":"miss","type":"transform","output":false}
        ]),
        &[
            ("note", "out", "hold"),
            ("hold", "matched", "hit"),
            ("hold", "timeout", "miss"),
        ],
    );
    h.start(id, definition, json!({"id":"A1"}), json!({}))
        .await?;
    wait_for_timer(&h, id).await?;
    assert_eq!(h.connect.count(WRITE), 1);
    let before = h.handle(id).describe(Default::default()).await?;

    let h = h.restart_worker(Default::default()).await?;
    h.signed(
        "/workflows/resume-after-write/signal/event",
        json!({"eventName":"settled","correlationKey":"A1","payload":{"paid":true}}),
    )
    .header("x-archway-org-id", ORG)
    .send()
    .await?
    .error_for_status()?;
    let run = h.finish(id).await?;
    let after = h.handle(id).describe(Default::default()).await?;
    assert_eq!(before.run_id(), after.run_id());
    assert_eq!(run.output, json!({"added":true}));
    assert_eq!(h.connect.count(WRITE), 1);
    assert_eq!(
        h.connect.keys(WRITE),
        [(Some("A1".into()), Some("A1".into()))]
    );
    h.shutdown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worker_crash_during_a_write_fails_without_sending_again() -> TestResult<()> {
    let h = Harness::new().await?;
    let id = "crash-during-write";
    let definition = flow(
        json!([
            {"id":"hold","type":"hold_until","timeoutSec":60,
                "eventName":"settled","correlationKey":{"$expr":"trigger.id"}},
            {"id":"note","type":"connect_tool","tool":WRITE,"schemaHash":h.pins[WRITE],
                "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"trigger.id"},
                "retry":{"maxAttempts":5}},
            {"id":"miss","type":"stop_and_error"}
        ]),
        &[("hold", "matched", "note"), ("hold", "timeout", "miss")],
    );
    h.start(id, definition, json!({"id":"A1"}), json!({}))
        .await?;
    wait_for_timer(&h, id).await?;
    let handle = h.handle(id);
    let before = handle.describe(Default::default()).await?;
    let signal = ConnectionsEventSignal {
        event_id: None,
        org_id: Some(ORG.into()),
        event_name: "settled".into(),
        correlation_key: Some("A1".into()),
        payload: json!({"paid":true}),
    };
    let h = h.crash_during_write(id, signal, WRITE).await?;
    let handle = h.handle(id);
    assert!(
        timeout(
            Duration::from_secs(20),
            handle.get_result(Default::default())
        )
        .await?
        .is_err()
    );
    let after = handle.describe(Default::default()).await?;
    assert_eq!(before.run_id(), after.run_id());
    assert_eq!(after.status(), WorkflowExecutionStatus::Failed);
    let records = h.records.lock().unwrap().clone();
    let note = records
        .iter()
        .rev()
        .find(|r| r["node_id"] == "note")
        .unwrap();
    assert_eq!(note["status"], "failed");
    assert_eq!(note["run_status"], "failed");
    wait_for_event(&h, id, |e| {
        matches!(e, Attributes::ActivityTaskTimedOutEventAttributes(_))
    })
    .await?;
    h.replay
        .replay_workflow(handle.fetch_history(Default::default()))
        .await?;
    assert_eq!(
        h.connect.keys(WRITE),
        [(Some("A1".into()), Some("A1".into()))]
    );
    h.shutdown().await
}

async fn hold_until(h: &Harness) -> TestResult<()> {
    let trigger = json!({"eventName":"settled","id":"A1"});
    let signal = json!({"eventName":"settled","correlationKey":"A1","payload":{"paid":true}});
    h.start("matched", hold(30), trigger.clone(), json!({}))
        .await?;
    wait_for_timer(h, "matched").await?;
    assert!(
        h.records
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["run_id"] == "matched"
                && r["node_id"] == "hold"
                && r["status"] == "waiting"
                && r["run_status"] == "waiting")
    );
    let path = "/workflows/matched/signal/event";
    let mut other = signal.clone();
    other["orgId"] = json!("other-org");
    assert_eq!(
        h.signed(path, other.clone()).send().await?.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        h.signed(path, other)
            .header("x-archway-org-id", ORG)
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        h.signed(path, signal.clone()).send().await?.status(),
        StatusCode::BAD_REQUEST
    );
    let mut blank = signal.clone();
    blank["eventName"] = json!(" ");
    assert_eq!(
        h.signed(path, blank)
            .header("x-archway-org-id", ORG)
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    h.signed(path, signal.clone())
        .header("x-archway-org-id", ORG)
        .send()
        .await?
        .error_for_status()?;
    let run = h.finish("matched").await?;
    assert_eq!(run.records[1]["node_id"], "hit");
    assert_eq!(
        run.output,
        json!({"matched":true,"eventName":"settled","correlationKey":"A1","payload":{"paid":true}})
    );
    assert!(run.history.events().iter().any(|e| matches!(
        e.attributes,
        Some(Attributes::TimerCanceledEventAttributes(_))
    )));

    h.start("timeout", hold(2), trigger, json!({})).await?;
    wait_for_timer(h, "timeout").await?;
    for org_id in [Some("other-org".to_owned()), None] {
        h.handle("timeout")
            .signal(
                FlowRun::connections_event,
                ConnectionsEventSignal {
                    event_id: None,
                    org_id,
                    event_name: "settled".into(),
                    correlation_key: Some("A1".into()),
                    payload: json!({"paid":true}),
                },
                Default::default(),
            )
            .await?;
    }
    for (name, key, paid) in [
        ("settled", "A2", true),
        ("settled", "A1", false),
        ("other", "A1", true),
    ] {
        h.signed(
            "/workflows/timeout/signal/event",
            json!({
                "orgId":ORG, "eventName":name, "correlationKey":key,"payload":{"paid":paid}
            }),
        )
        .send()
        .await?
        .error_for_status()?;
    }
    let run = h.finish("timeout").await?;
    assert_eq!(run.records[1]["node_id"], "miss");
    assert_eq!(
        run.output,
        json!({"matched":false,"timedOut":true,"eventName":"settled"})
    );
    let signals = run.history.events().iter().filter(|event| {
        matches!(&event.attributes, Some(Attributes::WorkflowExecutionSignaledEventAttributes(s))
             if s.signal_name == "connections.event")
    });
    assert_eq!(signals.count(), 5);
    Ok(())
}

async fn buffered_events(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"first","type":"hold_until","eventName":"opened"},
            {"id":"second","type":"hold_until","eventName":"updated"},
            {"id":"third","type":"hold_until","eventName":"updated"},
            {"id":"done","type":"transform","output":[
                {"$expr":"steps.first.output.payload"}, {"$expr":"steps.second.output.payload"},
                {"$expr":"steps.third.output.payload"}
            ]}
        ]),
        &[
            ("first", "matched", "second"),
            ("second", "matched", "third"),
            ("third", "matched", "done"),
        ],
    );
    h.start("early", definition, json!({}), json!({})).await?;
    wait_for_timer(h, "early").await?;
    for (name, payload) in [
        ("updated", 1),
        ("updated", 1),
        ("updated", 2),
        ("opened", 0),
    ] {
        h.signed(
            "/workflows/early/signal/event",
            json!({
                "orgId":ORG, "eventName":name, "payload":payload,"eventId":format!("event-{payload}")
            }),
        )
        .send()
        .await?
        .error_for_status()?;
    }
    let run = h.finish("early").await?;
    assert_eq!(run.output, json!([0, 1, 2]));
    Ok(())
}

async fn for_each(h: &Harness) -> TestResult<()> {
    let item = json!({"id":"map_item","type":"transform","output":{
        "index":{"$expr":"loop.index"}, "value":{"$expr":"loop.item"}
    }});
    let definition = flow(
        json!([
            {"id":"each","type":"for_each","items":{"$expr":"trigger.items"},
                "batchSize":25,"maxConcurrency":5,"body":[item]},
            {"id":"done","type":"transform","output":{"$expr":"steps.each.output"}}
        ]),
        &[("each", "after_loop", "done")],
    );
    let items = (0..1000).collect::<Vec<_>>();
    let run = h
        .run("thousand", definition.clone(), json!({"items":items}))
        .await?;
    let events = run.history.events();
    eprintln!("for_each 1000-item parent history events: {}", events.len());
    assert!(events.len() < 500);
    assert_eq!(run.output["count"], 1000);
    assert_eq!(run.output["batchCount"], 40);
    let results = run.output["results"].as_array().unwrap();
    assert_eq!(results.len(), 1000);
    for (i, result) in results.iter().enumerate() {
        assert_eq!(result, &json!({"index":i, "value":i}));
    }
    assert_eq!(run.records.len(), 2);
    let mut batches = 0usize;
    let mut in_flight = 0;
    for event in events {
        match &event.attributes {
            Some(Attributes::StartChildWorkflowExecutionInitiatedEventAttributes(child)) => {
                assert_eq!(child.workflow_type.as_ref().unwrap().name, "FlowBatchChild");
                assert_eq!(child.workflow_id, format!("thousand:each:batch:{batches}"));
                assert_eq!(in_flight, batches % 5);
                batches += 1;
                in_flight += 1;
            }
            Some(Attributes::ChildWorkflowExecutionCompletedEventAttributes(_)) => {
                in_flight -= 1;
            }
            _ => {}
        }
    }
    assert_eq!((batches, in_flight), (40, 0));
    let batch = h
        .worker
        .client
        .get_workflow_handle::<FlowBatchChild>("thousand:each:batch:39");
    h.replay
        .replay_workflow(batch.fetch_history(Default::default()))
        .await?;

    let empty = h.run("empty", definition, json!({"items":[]})).await?;
    assert_eq!(empty.output, json!({"count":0,"batchCount":0,"results":[]}));
    assert!(!empty.history.events().iter().any(|e| matches!(
        e.attributes,
        Some(Attributes::StartChildWorkflowExecutionInitiatedEventAttributes(_))
    )));

    let external = flow(
        json!([
            {"id":"each","type":"for_each","items":["first","next"]},
            item,
            {"id":"done","type":"transform","output":{"$expr":"steps.each.output.results"}}
        ]),
        &[("each", "item", "map_item"), ("each", "done", "done")],
    );
    let run = h.run("external", external, json!({})).await?;
    assert_eq!(run.records.len(), 2);
    assert_eq!(
        run.output,
        json!([{"index":0,"value":"first"},{"index":1,"value":"next"}])
    );

    let graph = flow(
        json!([
            {"id":"each","type":"for_each","items":["first"],"body":{
                "nodes":[item,{"id":"last","type":"transform","output":{"$expr":"steps.map_item.output.value"}}],
                "edges":[{"from":"map_item","port":"out","to":"last"}]
            }}
        ]),
        &[],
    );
    let run = h.run("inline-graph", graph, json!({})).await?;
    assert_eq!(
        run.output,
        json!({"count":1,"batchCount":1,"results":["first"]})
    );
    Ok(())
}

fn background_loop() -> Value {
    let mut child = flow(
        json!([
            {"id":"delay","type":"wait","durationSec":2},
            {"id":"echo","type":"transform","output":{"$expr":"trigger.item"}}
        ]),
        &[("delay", "out", "echo")],
    );
    child["slug"] = json!("background");
    flow(
        json!([
            {"id":"each","type":"for_each","batchSize":2,"items":["first","second","third"],"body":[
                {"id":"launch","type":"subflow","flowVersionId":"v1","definition":child,
                 "waitForResult":false,"input":{"item":{"$expr":"loop.item"}}}
            ]}
        ]),
        &[],
    )
}

#[test]
fn background_loop_validates_including_embedded_definition() {
    let report = flows_kernel::validate_flow_value(&background_loop());
    assert!(report.valid && report.warnings.is_empty(), "{report:?}");
}

async fn async_subflows_in_batch(h: &Harness) -> TestResult<()> {
    let parent = h
        .run("background-loop", background_loop(), json!({}))
        .await?;
    assert_eq!(parent.output["batchCount"], 2);
    for (i, item) in ["first", "second", "third"].into_iter().enumerate() {
        let batch_id = format!("background-loop:each:batch:{}", i / 2);
        let id = format!("{batch_id}:launch:{i}:subflow");
        assert_eq!(
            parent.output["results"][i],
            json!({
                "workflowId":id,"started":true,"waitForResult":false
            })
        );
        if i % 2 == 0 {
            let batch = h
                .worker
                .client
                .get_workflow_handle::<FlowBatchChild>(batch_id);
            h.replay
                .replay_workflow(batch.fetch_history(Default::default()))
                .await?;
        }
        assert_eq!(h.finish(&id).await?.output, item);
    }
    Ok(())
}

async fn invalid_loops(h: &Harness) -> TestResult<()> {
    let invalid = [
        json!({}),
        json!({"items":false}),
        json!({"items":[],"batchSize":0}),
        json!({"items":[],"batchSize":101}),
        json!({"items":[],"maxConcurrency":0}),
        json!({"items":[],"maxConcurrency":21}),
    ];
    for (i, mut node) in invalid.into_iter().enumerate() {
        node["id"] = json!("invalid");
        node["type"] = json!("for_each");
        node["onError"] = json!({"strategy":"continue"});
        let definition = flow(
            json!([
                node, {"id":"report","type":"transform","output":{"$expr":"steps.invalid"}}
            ]),
            &[("invalid", "after_loop", "report")],
        );
        let run = h
            .run(&format!("invalid-loop-{i}"), definition, json!({}))
            .await?;
        assert_eq!(run.output["error"]["code"], "INVALID_FOREACH");
        assert!(run.output.get("output").is_none());
    }
    Ok(())
}

fn parallel_flow(branches: Value, merge: Value) -> Value {
    let branches = branches.as_array().unwrap();
    let ports: Vec<_> = branches.iter().map(|b| b["id"].as_str().unwrap()).collect();
    let mut nodes = vec![json!({"id":"fork","type":"parallel","branches":ports})];
    let mut routes = vec![("merge", "out", "done")];
    for (branch, &name) in branches.iter().zip(&ports) {
        nodes.push(branch.clone());
        routes.push(("fork", name, name));
        let port = if branch["type"] == "branch" {
            "true"
        } else {
            "out"
        };
        routes.push((name, port, "merge"));
    }
    nodes.push(merge);
    nodes.push(json!({"id":"done","type":"transform","output":{"$expr":"steps.merge.output"}}));
    flow(json!(nodes), &routes)
}

async fn parallel(h: &Harness) -> TestResult<()> {
    let fast = json!({"id":"fast","type":"transform","output":{"value":1}});
    let slow = json!({"id":"delay","type":"wait","durationSec":30});
    let skipped = parallel_flow(
        json!([
            fast, {"id":"optional","type":"branch","condition":{"$expr":"trigger.include"}}
        ]),
        json!({"id":"merge","type":"merge","mode":"wait_all_reachable"}),
    );
    let run = h.run("skip", skipped, json!({"include":false})).await?;
    assert_eq!(
        run.output,
        json!({
            "mode":"wait_all_reachable","branches":{"fast":{"value":1}},"skipped":["optional"]
        })
    );
    assert_eq!(run.step("merge")["output_json"], run.output);

    let race = parallel_flow(
        json!([fast, slow]),
        json!({"id":"merge","type":"merge","mode":"first_completed"}),
    );
    let start = Instant::now();
    let winner = h.run("race", race, json!({})).await?;
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(
        winner.output,
        json!({
            "mode":"first_completed","winner":"fast","output":{"value":1},"branches":{"fast":{"value":1}}
        })
    );

    let quorum = parallel_flow(
        json!([
            fast, slow, {"id":"next","type":"transform","output":{"value":2}}
        ]),
        json!({"id":"merge","type":"merge","mode":"n_of","n":2}),
    );
    let start = Instant::now();
    let run = h.run("quorum", quorum, json!({})).await?;
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(run.output["mode"], "n_of");
    assert_eq!(run.output["n"], 2);
    assert_eq!(
        run.output["branches"],
        json!({"fast":{"value":1},"next":{"value":2}})
    );
    let mut completed = run.output["completed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    completed.sort_unstable();
    assert_eq!(completed, ["fast", "next"]);

    let join = parallel_flow(
        json!([
            {"id":"prices","type":"transform","output":[{"orderId":"B","cost":2},{"orderId":"A","cost":1}]},
            {"id":"paid","type":"transform","output":{"orderId":"A","paid":true}}
        ]),
        json!({"id":"merge","type":"merge","mode":"join_by_key","joinKey":"orderId"}),
    );
    let run = h.run("join", join, json!({})).await?;
    let a = json!({"orderId":"A","cost":1,"paid":true});
    let b = json!({"orderId":"B","cost":2});
    assert_eq!(run.output["mode"], "join_by_key");
    assert_eq!(run.output["key"], "orderId");
    assert_eq!(run.output["items"], json!([a, b]));
    assert_eq!(run.output["byKey"], json!({"s:A":a,"s:B":b}));
    assert_eq!(
        run.output["branches"]["paid"],
        json!({"orderId":"A","paid":true})
    );
    Ok(())
}

async fn cancel_pending_branches(h: &Harness) -> TestResult<()> {
    let mut child = flow(json!([{"id":"delay","type":"wait","durationSec":30}]), &[]);
    child["slug"] = json!("slow-child");
    let parent = flow(
        json!([
            {"id":"fork","type":"parallel","branches":["child","first","other"]},
            {"id":"slow","type":"subflow","flowVersionId":"v1","definition":child},
            {"id":"release","type":"hold_until","eventName":"release","timeoutSec":30},
            {"id":"blocked","type":"hold_until","eventName":"other","timeoutSec":30},
            {"id":"join","type":"merge","mode":"first_completed"}
        ]),
        &[
            ("fork", "child", "slow"),
            ("fork", "first", "release"),
            ("fork", "other", "blocked"),
            ("slow", "out", "join"),
            ("release", "matched", "join"),
            ("blocked", "matched", "join"),
        ],
    );
    h.start("cancel-branches", parent, json!({}), json!({}))
        .await?;
    wait_for_event(h, "cancel-branches", |event| {
        matches!(
            event,
            Attributes::ChildWorkflowExecutionStartedEventAttributes(_)
        )
    })
    .await?;
    let id = "cancel-branches:slow:branch:fork:child:subflow";
    wait_for_timer(h, id).await?;
    h.signed(
        "/workflows/cancel-branches/signal/event",
        json!({
            "eventName":"release", "payload":{}, "orgId":ORG,
        }),
    )
    .send()
    .await?
    .error_for_status()?;
    let run = timeout(Duration::from_secs(5), h.finish("cancel-branches")).await??;
    assert_eq!(run.output["winner"], "first");
    assert_eq!(run.step("blocked")["status"], "cancelled");
    assert_eq!(run.step("slow")["status"], "cancelled");
    assert_eq!(
        run.history
            .events()
            .iter()
            .filter(|event| matches!(
                event.attributes,
                Some(Attributes::TimerCanceledEventAttributes(_))
            ))
            .count(),
        2
    );
    let child = h.handle(id);
    assert_eq!(
        child.describe(Default::default()).await?.status(),
        WorkflowExecutionStatus::Canceled
    );
    h.replay
        .replay_workflow(child.fetch_history(Default::default()))
        .await?;
    Ok(())
}

async fn unreachable_merge(h: &Harness) -> TestResult<()> {
    for (mode, code) in [
        ("first_completed", "MERGE_NO_REACHABLE_BRANCH"),
        ("n_of", "MERGE_QUORUM_NOT_MET"),
    ] {
        let mut merge =
            json!({"id":"merge","type":"merge","mode":mode,"onError":{"strategy":"continue"}});
        if mode == "n_of" {
            merge["n"] = json!(2);
        }
        let graph = parallel_flow(
            json!([
                {"id":"left","type":"branch","condition":{"$expr":"trigger.left"}},
                {"id":"right","type":"branch","condition":{"$expr":"trigger.right"}}
            ]),
            merge,
        );
        let run = h
            .run(mode, graph, json!({"left":false,"right":mode=="n_of"}))
            .await?;
        assert_eq!(run.step("merge")["status"], "failed");
        assert_eq!(run.step("merge")["error_summary"], code);
    }
    Ok(())
}

async fn subflows(h: &Harness) -> TestResult<()> {
    let mut sync = flow(
        json!([
            {"id":"input","type":"transform","output":{"$expr":"trigger.orderId"}},
            {"id":"result","type":"transform","output":{"order":{"$expr":"steps.input.output"}}}
        ]),
        &[("input", "out", "result")],
    );
    sync["slug"] = json!("sync-child");
    let mut background = flow(
        json!([
            {"id":"slow","type":"wait","durationSec":2},
            {"id":"done","type":"transform","output":{"$expr":"trigger.order"}}
        ]),
        &[("slow", "out", "done")],
    );
    background["slug"] = json!("async-child");
    let parent = flow(
        json!([
            {"id":"sync","type":"subflow","flowVersionId":"v1","definition":sync,"waitForResult":true,
                "input":{"orderId":{"$expr":"trigger.id"}}},
            {"id":"launch","type":"subflow","flowSlug":"async-child","flowVersionId":"v2",
                "input":{"$expr":"steps.sync.output"},"waitForResult":false},
            {"id":"done","type":"transform","output":{
                "sync":{"$expr":"steps.sync.output"}, "launch":{"$expr":"steps.launch.output"}
            }}
        ]),
        &[("sync", "out", "launch"), ("launch", "out", "done")],
    );
    h.start(
        "parent",
        parent,
        json!({"id":"A1"}),
        json!({"async-child:v2":background}),
    )
    .await?;
    let run = h.finish("parent").await?;
    let id = "parent:launch:subflow";
    assert_eq!(
        run.output,
        json!({
            "sync":{"order":"A1"},"launch":{"workflowId":id,"started":true,"waitForResult":false}
        })
    );
    assert_eq!(run.records.len(), 3);
    assert_eq!(
        h.handle(id).describe(Default::default()).await?.status(),
        WorkflowExecutionStatus::Running
    );
    let child = h.finish(id).await?;
    assert_eq!(child.output, "A1");
    assert!(!child.history.events().iter().any(|e| matches!(
        e.attributes,
        Some(Attributes::ActivityTaskScheduledEventAttributes(_))
    )));
    Ok(())
}

fn check_error(run: &harness::Run, code: &str) {
    assert_eq!(run.output["error"]["code"], code);
    assert!(
        run.output["error"]["message"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(run.output.get("output").is_none());
    assert_eq!(run.step("call")["status"], "failed");
    assert_eq!(run.step("call")["error_summary"], code);
    assert_eq!(run.step("call")["run_status"], "running");
}

async fn replay_inline_shape_and_local_read(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"shape","type":"transform","input":{},
             "fields":{"id":{"$expr":"concat('order-', trigger.number)"}}},
            {"id":"read","type":"connect_tool","tool":READ,"schemaHash":h.pins[READ],
             "sideEffects":"none","args":{"orderId":{"$expr":"steps.shape.output.id"}}}
        ]),
        &[("shape", "out", "read")],
    );
    let before = h.connect.count(READ);
    h.connect.reply_once(
        READ,
        json!({"found":true,"body":"Example header: Bearer test-1234"}),
    );
    let run = h
        .run("shape-read-batch", definition, json!({"number":"42"}))
        .await?;
    assert_eq!(h.connect.count(READ), before + 1);
    assert_eq!(h.connect.args(READ)[before], json!({"orderId":"order-42"}));
    assert_eq!(run.output, json!({"found":true,"body":null}));
    assert_eq!(run.step("read")["output_json"], run.output);
    assert_eq!(run.step("shape")["output_json"]["id"], "order-42");

    assert_eq!(
        run.local_activities()?,
        [
            "connect.invoke_tool_with_meta",
            "control_plane.record_steps_batch"
        ]
    );

    let mut events = run.history.events().to_vec();
    let Some(Attributes::WorkflowExecutionStartedEventAttributes(start)) =
        &mut events[0].attributes
    else {
        panic!("missing workflow start")
    };
    let input = &mut start.input.as_mut().unwrap().payloads[0].data;
    let mut request: Value = serde_json::from_slice(input)?;
    assert_eq!(request["activity_timeout_sec"], 2);
    request["activity_timeout_sec"] = json!(90);
    *input = serde_json::to_vec(&request)?;
    h.replay.replay_workflow(History { events }.into()).await?;
    Ok(())
}

async fn error_and_retry(h: &Harness) -> TestResult<()> {
    let read = json!({"id":"call","type":"query","tool":READ, "schemaHash":h.pins[READ],
        "query":{"orderId":"B2"},"retry":{"maxAttempts":2,"initialIntervalMs":100,
            "maximumIntervalMs":500,"backoffCoefficient":1.5}});
    let mut route = read.clone();
    route["onError"] = json!({"strategy":"route"});
    let report = json!({"id":"report","type":"transform","output":{"$expr":"steps.call"}});
    h.connect.drift(READ, true);
    let run = h
        .run(
            "route",
            flow(
                json!([
                    route,report,{"id":"wrong","type":"stop_and_error"}
                ]),
                &[("call", "error", "report"), ("call", "out", "wrong")],
            ),
            json!({}),
        )
        .await?;
    h.connect.drift(READ, false);
    check_error(&run, "SCHEMA_HASH_MISMATCH");

    let before = h.connect.count(READ);
    let (started, resume) = h.connect.pause_next(READ);
    h.connect.delay(READ, Duration::from_secs(3));
    h.start("retry", flow(json!([read]), &[]), json!({}), json!({}))
        .await?;
    timeout(Duration::from_secs(5), started).await??;
    h.connect.delay(READ, Duration::ZERO);
    resume.send(()).unwrap();
    let retry = h.finish("retry").await?;
    assert_eq!(retry.output, json!({"orderId":"B2","found":true}));
    assert_eq!(h.connect.count(READ), before + 2);

    let write = json!({"id":"call","type":"connect_tool","tool":WRITE,"schemaHash":h.pins[WRITE],
        "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"trigger.id"},
        "retry":{"maxAttempts":5},"onError":{"strategy":"continue"}});
    h.connect.fail_after_send(WRITE, true);
    let once = h
        .run(
            "continue",
            flow(json!([write, report]), &[("call", "out", "report")]),
            json!({"id":"write-once"}),
        )
        .await?;
    check_error(&once, "CONNECT_TRANSPORT");
    assert_eq!(h.connect.count(WRITE), 1);
    assert_eq!(
        h.connect.keys(WRITE),
        vec![(Some("write-once".into()), Some("write-once".into()))]
    );

    let mut long_retry = read;
    long_retry["sideEffects"] = json!("none");
    long_retry["retry"] = json!({"maxAttempts":4});
    let remote = h
        .run("four-attempts", flow(json!([long_retry]), &[]), json!({}))
        .await?;
    for (run, attempts) in [(&retry, 2), (&once, 1), (&remote, 4)] {
        let mut policies = run
            .history
            .events()
            .iter()
            .filter_map(|e| match &e.attributes {
                Some(Attributes::ActivityTaskScheduledEventAttributes(task))
                    if task.activity_type.as_ref()?.name == "connect.invoke_tool_with_meta" =>
                {
                    task.retry_policy.as_ref()
                }
                _ => None,
            });
        let policy = policies.next().unwrap();
        assert!(policies.next().is_none());
        assert_eq!(policy.maximum_attempts, attempts);
        if attempts == 2 {
            assert_eq!(policy.initial_interval.as_ref().unwrap().nanos, 100_000_000);
            assert_eq!(policy.maximum_interval.as_ref().unwrap().nanos, 500_000_000);
            assert_eq!(policy.backoff_coefficient, 1.5);
        }
    }
    Ok(())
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

async fn negative_control(h: &Harness) -> TestResult<()> {
    let mutated = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<MutatedFlowRun>()?
            .build(),
    )?;
    let result = mutated
        .replay_workflow(h.handle("first").fetch_history(Default::default()))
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

async fn draft_run_mode(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"skipme","type":"transform","runMode":"draft","output":{"hit":true}},
            {"id":"after","type":"transform","output":{"$expr":"steps.skipme.output"}}
        ]),
        &[("skipme", "out", "after")],
    );
    let run = h.run("draft-run-mode", definition, json!({})).await?;
    let skipped = json!({"skipped":true, "runMode":"draft", "nodeId":"skipme"});
    assert_eq!(run.output, skipped);
    assert_eq!(run.step("skipme")["status"], "skipped");
    assert_eq!(run.step("after")["status"], "succeeded");
    Ok(())
}

async fn nth_pending_action(h: &Harness, id: &str, node: &str, n: usize) -> TestResult<String> {
    timeout(Duration::from_secs(10), async {
        loop {
            let mut seen: Vec<String> = Vec::new();
            for record in h.records.lock().unwrap().iter() {
                if record["run_id"] == id
                    && record["node_id"] == node
                    && record["status"] == "waiting_approval"
                    && let Some(action) = record["ledger_action_id"].as_str()
                    && !seen.iter().any(|known| known == action)
                {
                    seen.push(action.to_owned());
                }
            }
            if let Some(action) = seen.into_iter().nth(n) {
                return TestResult::Ok(action);
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?
}

async fn pending_action(h: &Harness, id: &str, node: &str) -> TestResult<String> {
    nth_pending_action(h, id, node, 0).await
}

async fn decide_manual(h: &Harness, id: &str, decision: &Value) -> TestResult<()> {
    let path = format!("/workflows/{id}/signal/decision");
    let response = h
        .signed(&path, decision.clone())
        .header("x-archway-org-id", ORG)
        .send()
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(())
}

fn last_record<'a>(run: &'a harness::Run, node: &str) -> &'a Value {
    run.records
        .iter()
        .rev()
        .find(|r| r["node_id"] == node)
        .unwrap_or_else(|| panic!("missing step {node}"))
}

async fn manual_run_mode(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"gated","type":"transform","runMode":"manual","output":{"ran":true}},
            {"id":"after","type":"transform","output":{"$expr":"steps.gated.output"}}
        ]),
        &[("gated", "out", "after")],
    );
    h.start("manual-approved", definition.clone(), json!({}), json!({}))
        .await?;
    let action = pending_action(h, "manual-approved", "gated").await?;
    assert_eq!(h.ledger.ttl(&action), Some(86400));
    assert!(
        h.records
            .lock()
            .unwrap()
            .iter()
            .all(|r| r["run_id"] != "manual-approved" || r["node_id"] != "after")
    );
    decide_manual(h, "manual-approved", &h.ledger.approve(&action)).await?;
    let run = h.finish("manual-approved").await?;
    assert_eq!(run.output, json!({"ran":true}));
    let gated = last_record(&run, "gated");
    assert_eq!(gated["status"], "succeeded");
    assert_eq!(gated["ledger_action_id"], action);
    assert_eq!(h.ledger.completion(&action).body["outcome"], "succeeded");
    assert_eq!(h.ledger.attempts(&action), 1);
    assert_eq!(h.ledger.verifications(&action), 0);
    assert_eq!(
        h.ledger.proposed_action("manual-approved:gated#manual"),
        Some(action.clone())
    );
    assert_eq!(h.ledger.proposed_action("manual-approved:gated"), None);

    h.start("manual-rejected", definition, json!({}), json!({}))
        .await?;
    let action = pending_action(h, "manual-rejected", "gated").await?;
    decide_manual(h, "manual-rejected", &h.ledger.reject(&action)).await?;
    let failure = timeout(
        Duration::from_secs(10),
        h.handle("manual-rejected").get_result(Default::default()),
    )
    .await?
    .unwrap_err();
    assert!(
        format!("{failure:?}").contains("MANUAL_STEP_REJECTED"),
        "{failure:?}"
    );
    let records = h.records.lock().unwrap().clone();
    let gated = records
        .iter()
        .rev()
        .find(|r| r["run_id"] == "manual-rejected" && r["node_id"] == "gated")
        .unwrap();
    assert_eq!(gated["status"], "failed");
    assert_eq!(gated["error_summary"], "MANUAL_STEP_REJECTED");
    assert!(
        records
            .iter()
            .all(|r| r["run_id"] != "manual-rejected" || r["node_id"] != "after")
    );
    Ok(())
}

async fn manual_approval_node(h: &Harness) -> TestResult<()> {
    let definition = flow(
        json!([
            {"id":"gate","type":"approval","runMode":"manual","ledgerAction":"support.add_note",
             "target":"ticket-1","input":{"note":"hi"}},
            {"id":"after","type":"transform","output":{"$expr":"steps.gate.output.decision"}}
        ]),
        &[("gate", "approved", "after")],
    );
    let id = "manual-approval-node";
    h.start(id, definition, json!({}), json!({})).await?;
    let confirmation = nth_pending_action(h, id, "gate", 0).await?;
    decide_manual(h, id, &h.ledger.approve(&confirmation)).await?;
    let own = nth_pending_action(h, id, "gate", 1).await?;
    assert_ne!(confirmation, own);
    decide_manual(h, id, &h.ledger.approve(&own)).await?;
    let run = h.finish(id).await?;
    assert_eq!(run.output, json!("approved"));
    assert_eq!(
        h.ledger.proposed_action(&format!("{id}:gate#manual")),
        Some(confirmation.clone())
    );
    assert_eq!(h.ledger.proposed_action(&format!("{id}:gate")), Some(own));
    assert_eq!(
        h.ledger.completion(&confirmation).body["outcome"],
        "succeeded"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wave1_1_control_flow() -> TestResult<()> {
    let h = Harness::new().await?;
    async_subflows_in_batch(&h).await?;
    switch(&h).await?;
    draft_run_mode(&h).await?;
    manual_run_mode(&h).await?;
    manual_approval_node(&h).await?;
    wait_and_refresh(&h).await?;
    cancellation_is_terminal(&h).await?;
    hold_until(&h).await?;
    buffered_events(&h).await?;
    for_each(&h).await?;
    invalid_loops(&h).await?;
    parallel(&h).await?;
    cancel_pending_branches(&h).await?;
    unreachable_merge(&h).await?;
    subflows(&h).await?;
    error_and_retry(&h).await?;
    replay_inline_shape_and_local_read(&h).await?;
    negative_control(&h).await?;
    h.shutdown().await
}
