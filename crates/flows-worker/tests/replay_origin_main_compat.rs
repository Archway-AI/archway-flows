//! Deterministic Temporal replay proof against real histories captured from
//! `origin/main` (`f7681eb`). No Temporal server or network access is required.

use std::time::Duration;

use flows_worker::workflow::{FlowBatchChild, FlowBatchChildV2, FlowRun, FlowRunV2};
use serde_json::{Value, json};
use temporalio_client::WorkflowHistory;
use temporalio_common::protos::temporal::api::history::v1::History;
use temporalio_common::protos::temporal::api::history::v1::{
    HistoryEvent, history_event::Attributes,
};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    WorkflowContext, WorkflowResult,
    workflow_replayer::{
        WorkflowReplayError, WorkflowReplayFailure, WorkflowReplayer, WorkflowReplayerOptions,
    },
};

const CODE_TIMEOUT_HISTORY: &[u8] = include_bytes!("fixtures/replay_f7681eb/code_timeout_v2.json");
const SPLIT_OUT_AGGREGATE_HISTORY: &[u8] =
    include_bytes!("fixtures/replay_f7681eb/split_out_aggregate_v2.json");
const STOP_AND_ERROR_TERMINAL_HISTORY: &[u8] =
    include_bytes!("fixtures/replay_f7681eb/stop_and_error_terminal_v1.json");
const STOP_AND_ERROR_ROUTED_HISTORY: &[u8] =
    include_bytes!("fixtures/replay_f7681eb/stop_and_error_routed_v1.json");

const NEW_PATCH_IDS: &[&str] = &[
    "flows-code-timeout-v2",
    "flows-data-shaping-v2",
    "flows-error-detail-v1",
    "flows-standalone-approval-v1",
    "flows-connect-simulated-meta-v1",
    "for_each_child_provenance_v1",
    "step_live_attested_v1",
    "flows-http-shadow-simulated-v1",
];

fn build_replayer() -> WorkflowReplayer {
    WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()
            .expect("register FlowRun")
            .register_workflow::<FlowRunV2>()
            .expect("register FlowRunV2")
            .register_workflow::<FlowBatchChild>()
            .expect("register FlowBatchChild")
            .register_workflow::<FlowBatchChildV2>()
            .expect("register FlowBatchChildV2")
            .build(),
    )
    .expect("construct WorkflowReplayer")
}

fn recorded_patch_ids(events: &[HistoryEvent]) -> Vec<String> {
    let mut ids = Vec::new();
    for event in events {
        if let Some(Attributes::MarkerRecordedEventAttributes(marker)) = &event.attributes
            && marker.marker_name == "core_patch"
            && let Some(payloads) = marker.details.get("patch-data")
            && let Some(first) = payloads.payloads.first()
            && let Ok(data) = serde_json::from_slice::<Value>(&first.data)
            && let Some(patch_id) = data.get("id").and_then(Value::as_str)
        {
            ids.push(patch_id.to_owned());
        }
    }
    ids
}

fn local_activity_types(events: &[HistoryEvent]) -> Vec<String> {
    let mut types = Vec::new();
    for event in events {
        if let Some(Attributes::MarkerRecordedEventAttributes(marker)) = &event.attributes
            && marker.marker_name == "core_local_activity"
            && let Some(payloads) = marker.details.get("data")
            && let Some(first) = payloads.payloads.first()
            && let Ok(data) = serde_json::from_slice::<Value>(&first.data)
            && let Some(name) = data.get("activity_type").and_then(Value::as_str)
        {
            types.push(name.to_owned());
        }
    }
    types
}

fn remote_activity_types(events: &[HistoryEvent]) -> Vec<String> {
    let mut types = Vec::new();
    for event in events {
        if let Some(Attributes::ActivityTaskScheduledEventAttributes(sched)) = &event.attributes
            && let Some(activity_type) = &sched.activity_type
        {
            types.push(activity_type.name.clone());
        }
    }
    types
}

fn assert_lacks_new_patches(events: &[HistoryEvent], label: &str) {
    let patches = recorded_patch_ids(events);
    assert!(
        !patches.is_empty(),
        "{label} expected recorded origin/main core_patch markers"
    );
    for patch_id in NEW_PATCH_IDS {
        assert!(
            !patches.iter().any(|p| p == patch_id),
            "{label} unexpectedly already contains PR #92 patch {patch_id}: {patches:?}"
        );
    }
}

async fn replay_fixture(bytes: &[u8], label: &str) -> Vec<HistoryEvent> {
    let history = WorkflowHistory::from_json(bytes)
        .unwrap_or_else(|err| panic!("failed to decode {label} history JSON: {err}"));
    let replayer = build_replayer();
    let result = replayer
        .replay_workflows([history])
        .await
        .unwrap_or_else(|err| panic!("replayer worker failed for {label}: {err}"))
        .pop()
        .expect("single replay result");
    assert_eq!(
        result.replay_failure, None,
        "{label} failed deterministic replay on current FlowRun: {:?}",
        result.replay_failure
    );
    let events = result.history.events().to_vec();
    assert!(!events.is_empty(), "{label} history must be non-empty");
    assert_lacks_new_patches(&events, label);
    events
}

#[tokio::test]
async fn replays_origin_main_code_timeout_history() {
    let events = replay_fixture(CODE_TIMEOUT_HISTORY, "code_timeout_v2").await;
    let patches = recorded_patch_ids(&events);
    assert!(
        patches.iter().any(|p| p == "flows-local-code-v1"),
        "expected legacy flows-local-code-v1 patch marker: {patches:?}"
    );
    let local = local_activity_types(&events);
    let remote = remote_activity_types(&events);
    assert!(
        local.iter().any(|a| a == "sandbox.run"),
        "expected default-timeout code node to run as local sandbox.run: {local:?}"
    );
    assert!(
        remote.iter().any(|a| a == "sandbox.run"),
        "expected timeoutMs=1500 code node to run as remote sandbox.run on f7681eb: {remote:?}"
    );
}

#[tokio::test]
async fn replays_origin_main_split_out_aggregate_history() {
    let events = replay_fixture(SPLIT_OUT_AGGREGATE_HISTORY, "split_out_aggregate_v2").await;
    let patches = recorded_patch_ids(&events);
    assert!(
        patches.iter().any(|p| p == "flows-runtime-batch-v1"),
        "expected legacy flows-runtime-batch-v1 inline shaping patch marker: {patches:?}"
    );
    assert!(
        events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowExecutionCompletedEventAttributes(_))
        )),
        "expected split_out+aggregate history to complete"
    );
    assert!(
        !events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerStartedEventAttributes(_))
        )),
        "expected legacy float sum branch without TimerStarted"
    );
}

#[tokio::test]
async fn replays_origin_main_stop_and_error_terminal_history() {
    let events = replay_fixture(
        STOP_AND_ERROR_TERMINAL_HISTORY,
        "stop_and_error_terminal_v1",
    )
    .await;
    let failed = events.iter().find_map(|e| match &e.attributes {
        Some(Attributes::WorkflowExecutionFailedEventAttributes(attr)) => Some(attr),
        _ => None,
    });
    let failed = failed.expect("expected WorkflowExecutionFailed event");
    assert_eq!(
        failed.failure.as_ref().map(|f| f.message.as_str()),
        Some("STOP_AND_ERROR")
    );
}

#[tokio::test]
async fn replays_origin_main_stop_and_error_routed_history() {
    let events = replay_fixture(STOP_AND_ERROR_ROUTED_HISTORY, "stop_and_error_routed_v1").await;
    assert!(
        events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowExecutionCompletedEventAttributes(_))
        )),
        "expected routed stop_and_error history to complete"
    );
    assert!(
        !events.iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerStartedEventAttributes(_))
        )),
        "expected legacy routed error message branch without TimerStarted"
    );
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

#[tokio::test]
async fn mutated_workflow_fails_replay_on_origin_main_history_negative_control() {
    let history = WorkflowHistory::from_json(CODE_TIMEOUT_HISTORY).expect("decode history JSON");
    let mutated = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<MutatedFlowRun>()
            .expect("register MutatedFlowRun")
            .build(),
    )
    .expect("construct mutated WorkflowReplayer");
    let result = mutated.replay_workflow(history).await;
    assert!(
        matches!(
            result,
            Err(WorkflowReplayError::Replay(
                WorkflowReplayFailure::Nondeterminism { .. }
            ))
        ),
        "expected Nondeterminism failure on mutated workflow, got {result:?}"
    );
}

async fn rewrite_split_out_template_history(
    definition: Value,
    trigger_event: Value,
    expected_result: Value,
    local_activity_type: &str,
    timing_before_batch: bool,
    extra_patch_id: Option<&str>,
) -> Vec<HistoryEvent> {
    let base = WorkflowHistory::from_json(SPLIT_OUT_AGGREGATE_HISTORY)
        .expect("decode split_out_aggregate_v2 template");
    let mut events = base.into_events().await.expect("decode template events");

    // Rewrite WorkflowExecutionStarted input payload while preserving pre-patch core_patch markers.
    let Some(Attributes::WorkflowExecutionStartedEventAttributes(started)) =
        &mut events[0].attributes
    else {
        panic!("expected WorkflowExecutionStarted at index 0");
    };
    let input_payload = &mut started.input.as_mut().unwrap().payloads[0].data;
    let mut input: Value = serde_json::from_slice(input_payload).expect("decode FlowRunInput");
    if let Some(slug) = definition.get("slug").and_then(Value::as_str) {
        input["flow_slug"] = json!(slug);
    }
    input["definition"] = definition;
    input["trigger_event"] = trigger_event;
    *input_payload = serde_json::to_vec(&input).expect("encode FlowRunInput");

    // Update the single core_local_activity marker activity_type if needed.
    for event in &mut events {
        if let Some(Attributes::MarkerRecordedEventAttributes(marker)) = &mut event.attributes
            && marker.marker_name == "core_local_activity"
            && let Some(payloads) = marker.details.get_mut("data")
            && let Some(first) = payloads.payloads.first_mut()
        {
            let mut data: Value = serde_json::from_slice(&first.data).expect("decode la data");
            data["activity_type"] = json!(local_activity_type);
            first.data = serde_json::to_vec(&data).expect("encode la data");
        }
    }

    // Rewrite WorkflowExecutionCompleted result payload.
    for event in &mut events {
        if let Some(Attributes::WorkflowExecutionCompletedEventAttributes(completed)) =
            &mut event.attributes
            && let Some(result) = completed.result.as_mut()
            && let Some(first) = result.payloads.first_mut()
        {
            first.data = serde_json::to_vec(&expected_result).expect("encode completed result");
        }
    }

    // Reorder the last two template patches to match transform/for_each execution order:
    // `Step::record` checks `flows-step-timing-v1` BEFORE `flows-runtime-batch-v1`
    // (whereas `split_out` checked `flows-runtime-batch-v1` first for inline data shaping).
    let set_patch_id = |event: &mut HistoryEvent, id: &str| {
        if let Some(Attributes::MarkerRecordedEventAttributes(marker)) = &mut event.attributes
            && let Some(payloads) = marker.details.get_mut("patch-data")
            && let Some(first) = payloads.payloads.first_mut()
        {
            first.data =
                serde_json::to_vec(&json!({"id": id, "deprecated": false})).expect("encode patch");
        }
    };
    let patch_positions: Vec<usize> = events
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            matches!(
                &e.attributes,
                Some(Attributes::MarkerRecordedEventAttributes(m)) if m.marker_name == "core_patch"
            )
            .then_some(i)
        })
        .collect();
    assert!(
        patch_positions.len() >= 2,
        "expected template core_patch events"
    );
    let first_pos = patch_positions[patch_positions.len() - 2];
    let second_pos = patch_positions[patch_positions.len() - 1];
    let timing_pos = if timing_before_batch {
        set_patch_id(&mut events[first_pos], "flows-step-timing-v1");
        set_patch_id(&mut events[second_pos], "flows-runtime-batch-v1");
        first_pos
    } else {
        set_patch_id(&mut events[first_pos], "flows-runtime-batch-v1");
        set_patch_id(&mut events[second_pos], "flows-step-timing-v1");
        second_pos
    };

    // Optional negative-control helper: inject an extra core_patch marker right before `flows-step-timing-v1`
    // (where `Step::record` checks `step_live_attested_v1` inside `build_record_body`).
    if let Some(patch_id) = extra_patch_id {
        let mut cloned_patch = events[timing_pos].clone();
        set_patch_id(&mut cloned_patch, patch_id);
        let cloned_upsert = events[timing_pos + 1].clone();
        events.insert(timing_pos, cloned_upsert);
        events.insert(timing_pos, cloned_patch);
        for (idx, event) in events.iter_mut().enumerate() {
            event.event_id = (idx + 1) as i64;
        }
    }

    events
}

#[tokio::test]
async fn replays_pre_patch_three_step_batch_boundary_without_live_attested_nondeterminism() {
    // Three transform steps whose combined pre-patch StepBuffer size (including STEP_TIMING_V1_PATCH
    // timestamps) sits just under 192 KiB (196,608 B), so pre-patch execution flushes ONE
    // `control_plane.record_steps_batch` local activity (`[3]`).
    // Adding `"live_attested":true` (+21 B x 3 = +63 B) pushes total bytes over 196,608 B,
    // forcing a `[2, 1]` split into TWO local activities (`record_steps_batch` + `record_step`).
    // Because STEP_LIVE_ATTESTED_V1_PATCH ("step_live_attested_v1") gates `live_attested`,
    // replaying the pre-patch 1-batch history MUST succeed cleanly, while injecting the patch ID
    // into that same 1-batch history MUST fail with Nondeterminism (negative control).
    //
    // Each step record without output pad is ~460 B (+48 B for s3 run_finished_at/run_status);
    // 65,050-byte string pad per step puts 3 pre-patch records at ~196,578 B (within 30 B of 196,608 B),
    // and +63 B from live_attested pushes them to ~196,641 B (> 196,608 B).
    let pad = "a".repeat(65_085);
    let definition = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "replay-v22-batch-boundary",
        "title": "Pre-patch 192 KiB 3-step boundary",
        "tenant": { "connectProfileSlug": "store-primary" },
        "trigger": { "id": "start", "type": "manual" },
        "nodes": [
            { "id": "s1", "type": "transform", "output": { "pad": { "$expr": "trigger.pad" } } },
            { "id": "s2", "type": "transform", "output": { "pad": { "$expr": "trigger.pad" } } },
            { "id": "s3", "type": "transform", "output": { "pad": { "$expr": "trigger.pad" } } }
        ],
        "edges": [
            { "from": "start", "port": "out", "to": "s1" },
            { "from": "s1", "port": "out", "to": "s2" },
            { "from": "s2", "port": "out", "to": "s3" }
        ]
    });
    let trigger_event = json!({ "pad": pad });
    let expected_result = json!({ "status": "succeeded", "output": { "pad": pad } });

    let pre_patch_events = rewrite_split_out_template_history(
        definition.clone(),
        trigger_event.clone(),
        expected_result.clone(),
        "control_plane.record_steps_batch",
        false,
        None,
    )
    .await;
    assert_lacks_new_patches(&pre_patch_events, "v22_three_step_batch_boundary");

    // Pre-patch 1-batch history replays cleanly with ZERO nondeterminism!
    build_replayer()
        .replay_workflow(
            History {
                events: pre_patch_events,
            }
            .into(),
        )
        .await
        .expect("pre-patch 3-step 192 KiB boundary history must replay cleanly");

    // Negative control: injecting `step_live_attested_v1` into the SAME 1-batch history makes
    // FlowRun emit `"live_attested":true` (+63 B across 3 records), crossing 196,608 B and
    // triggering a second local activity -> MUST fail with Nondeterminism!
    let patched_conflict_events = rewrite_split_out_template_history(
        definition,
        trigger_event,
        expected_result,
        "control_plane.record_steps_batch",
        false,
        Some("step_live_attested_v1"),
    )
    .await;
    let conflict = build_replayer()
        .replay_workflow(
            History {
                events: patched_conflict_events,
            }
            .into(),
        )
        .await;
    assert!(
        matches!(
            conflict,
            Err(WorkflowReplayError::Replay(
                WorkflowReplayFailure::Nondeterminism { .. }
            ))
        ),
        "expected Nondeterminism when step_live_attested_v1 pushes 3 records past 192 KiB, got {conflict:?}"
    );
}

#[tokio::test]
async fn replays_pre_patch_empty_external_for_each_loop_without_nondeterminism() {
    let definition = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "replay-v22-empty-for-each",
        "title": "Pre-patch empty external for_each replay",
        "tenant": { "connectProfileSlug": "store-primary" },
        "trigger": { "id": "start", "type": "manual" },
        "nodes": [
            {
                "id": "each_item",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [
                    {
                        "id": "write_erp",
                        "type": "http_request",
                        "method": "POST",
                        "url": "https://erp.example.test/sync",
                        "idempotencyKey": { "$expr": "loop.item.id" }
                    }
                ]
            }
        ],
        "edges": [
            { "from": "start", "port": "out", "to": "each_item" }
        ]
    });
    let history_events = rewrite_split_out_template_history(
        definition,
        json!({ "items": [] }),
        json!({ "status": "succeeded", "output": [] }),
        "control_plane.record_step",
        true,
        None,
    )
    .await;
    assert_lacks_new_patches(&history_events, "v22_empty_external_for_each");
    build_replayer()
        .replay_workflow(
            History {
                events: history_events,
            }
            .into(),
        )
        .await
        .expect("pre-patch empty external-capable for_each history must replay cleanly");
}
