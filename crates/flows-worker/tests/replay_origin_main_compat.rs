//! Deterministic Temporal replay proof against real histories captured from
//! `origin/main` (`f7681eb`). No Temporal server or network access is required.

use std::time::Duration;

use flows_worker::workflow::{FlowBatchChild, FlowBatchChildV2, FlowRun, FlowRunV2};
use serde_json::Value;
use temporalio_client::WorkflowHistory;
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
