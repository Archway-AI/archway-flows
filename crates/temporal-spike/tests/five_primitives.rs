mod support;

use std::{
    sync::atomic::Ordering,
    time::{Duration, SystemTime},
};

use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use support::with_worker;
use temporal_spike::{Approval, ApprovalGate, Batch, CountOnce, Item, Outcome, Pipeline, Step};
use temporalio_client::{
    WorkflowIdConflictPolicy, WorkflowIdReusePolicy, WorkflowStartOptions,
    errors::WorkflowStartError,
    schedules::{
        CreateScheduleOptions, ScheduleAction, ScheduleDescriptionAction, ScheduleError,
        ScheduleOverlapPolicy, ScheduleSpec,
    },
    tonic::Code,
};
use temporalio_common::protos::temporal::api::history::v1::{
    History, HistoryEvent, history_event::Attributes,
};
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

#[tokio::test]
async fn rejects_duplicate_while_running_and_after_completion() -> Result<()> {
    with_worker(async |case| {
        let options = WorkflowStartOptions::new(&case.queue, &case.id)
            .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
            .id_conflict_policy(WorkflowIdConflictPolicy::Fail)
            .execution_timeout(Duration::from_secs(60))
            .build();
        let start = || {
            case.client
                .start_workflow(CountOnce::run, (), options.clone())
        };
        let handle = start().await?;
        ensure!(
            matches!(
                start().await,
                Err(WorkflowStartError::AlreadyStarted { .. })
            ),
            "running duplicate was not rejected as AlreadyStarted"
        );
        handle
            .signal(CountOnce::release, (), Default::default())
            .await?;
        ensure!(handle.get_result(Default::default()).await? == 1);
        ensure!(
            matches!(
                start().await,
                Err(WorkflowStartError::AlreadyStarted { .. })
            ),
            "closed duplicate was not rejected as AlreadyStarted"
        );
        ensure!(case.count.load(Ordering::SeqCst) == 1);
        Ok(())
    })
    .await
}

async fn replay_approval(events: Vec<HistoryEvent>) -> Result<()> {
    let options = WorkflowReplayerOptions::new()
        .register_workflow::<ApprovalGate>()?
        .build();
    WorkflowReplayer::new(options)?
        .replay_workflow(History { events }.into())
        .await?;
    Ok(())
}

#[tokio::test]
async fn approval_signal_beats_durable_timer() -> Result<()> {
    with_worker(async |case| {
        let handle = case
            .client
            .start_workflow(ApprovalGate::run, Duration::from_secs(30), case.options())
            .await?;
        loop {
            let history = handle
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
            sleep(Duration::from_millis(100)).await;
        }
        let approval = Approval {
            decision: "approved".into(),
            approver: "ops@archway.ai".into(),
            warrant_id: "war_123".into(),
        };
        handle
            .signal(ApprovalGate::decide, approval.clone(), Default::default())
            .await?;
        ensure!(handle.get_result(Default::default()).await? == Outcome::Approved(approval));
        let history = handle
            .fetch_history(Default::default())
            .into_events()
            .await?;
        let signal = history.iter().find_map(|event| match &event.attributes {
            Some(Attributes::WorkflowExecutionSignaledEventAttributes(a)) => Some(&a.signal_name),
            _ => None,
        });
        ensure!(signal.context("no signal in history")? == "approval_decision");
        replay_approval(history).await
    })
    .await
}

#[tokio::test]
async fn durable_timer_expires_without_signal() -> Result<()> {
    with_worker(async |case| {
        let handle = case
            .client
            .start_workflow(ApprovalGate::run, Duration::from_secs(1), case.options())
            .await?;
        ensure!(handle.get_result(Default::default()).await? == Outcome::Expired);
        let history = handle
            .fetch_history(Default::default())
            .into_events()
            .await?;
        ensure!(
            history
                .iter()
                .any(|e| matches!(e.attributes, Some(Attributes::TimerFiredEventAttributes(_))))
        );
        replay_approval(history).await
    })
    .await
}

#[tokio::test]
async fn dispatches_runtime_names_and_threads_json() -> Result<()> {
    with_worker(async |case| {
        let plan: Vec<Step> = serde_json::from_value(json!([
            {"step_id": "lookup", "activity_name": "connect.shopify_get_order", "input": {"id": "order_7"}},
            {"step_id": "review", "activity_name": "ledger.create_action", "input": {"kind": "review"}}
        ]))?;
        let handle = case.client.start_workflow(Pipeline::run, plan, case.options()).await?;
        let result = handle.get_result(Default::default()).await?;
        let expected = json!({
            "lookup": {"output": {"order_id": "order_7", "total": 42}},
            "review": {"output": {"kind": "review", "subject": "order_7", "amount": 42}}
        });
        ensure!(result == expected, "unexpected output {result}");

        let history = handle.fetch_history(Default::default()).into_events().await?;
        let mut names = Vec::new();
        for event in history {
            if let Some(Attributes::ActivityTaskScheduledEventAttributes(task)) = event.attributes {
                names.push(task.activity_type.context("missing activity type")?.name);
                let args = task.input.context("missing activity input")?;
                ensure!(args.payloads.len() == 1);
                let encoding = args.payloads[0].metadata.get("encoding").context("missing encoding")?;
                ensure!(encoding == b"json/plain");
            }
        }
        ensure!(names == ["connect.shopify_get_order", "ledger.create_action"]);
        Ok(())
    }).await
}

#[tokio::test]
async fn collects_children_in_input_order_with_derived_ids() -> Result<()> {
    with_worker(async |case| {
        let items = vec![
            json!({"sku": "z"}),
            json!({"sku": "a"}),
            json!({"sku": "z"}),
        ];
        let handle = case
            .client
            .start_workflow(Batch::run, items.clone(), case.options())
            .await?;
        let results = handle.get_result(Default::default()).await?;
        ensure!(results.len() == items.len());
        for (idx, item) in items.iter().enumerate() {
            ensure!(
                results[idx]
                    == json!({"workflow_id": format!("{}:item:{idx}", case.id), "item": item})
            );
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn schedule_pauses_triggers_real_workflow_and_deletes() -> Result<()> {
    with_worker(async |case| {
        let mut spec = ScheduleSpec::from_interval(Duration::from_secs(3600));
        // Exclude a coincidental automatic tick during the manual-trigger check.
        spec.start_time = Some(SystemTime::now() + Duration::from_secs(600));
        let input = json!({"source": "manual"});
        let schedule = case
            .client
            .create_schedule(
                format!("spike-{}", Uuid::new_v4()),
                CreateScheduleOptions::builder()
                    .action(ScheduleAction::start_workflow(
                        Item::run,
                        input.clone(),
                        &case.queue,
                        &case.id,
                    ))
                    .spec(spec)
                    .build(),
            )
            .await?;

        let check = timeout(Duration::from_secs(30), async {
            let desc = schedule.describe(Default::default()).await?;
            ensure!(!desc.paused() && desc.action_count() == 0);
            let ScheduleDescriptionAction::StartWorkflow(action) = desc.action() else {
                bail!("expected workflow action");
            };
            ensure!(
                action.workflow_type() == "SpikeItem"
                    && action.task_queue() == case.queue
                    && action.workflow_id() == case.id
            );
            let spec = desc
                .raw()
                .schedule
                .as_ref()
                .and_then(|s| s.spec.as_ref())
                .context("missing spec")?;
            ensure!(
                spec.interval.len() == 1
                    && spec.interval[0]
                        .interval
                        .as_ref()
                        .is_some_and(|d| d.seconds == 3600)
            );
            let note = "Wave 0.1 manual trigger";
            schedule.pause(Some(note), Default::default()).await?;
            let paused = schedule.describe(Default::default()).await?;
            ensure!(paused.paused() && paused.note() == Some(note));
            schedule
                .trigger(ScheduleOverlapPolicy::Unspecified, Default::default())
                .await?;
            let started = loop {
                let desc = schedule.describe(Default::default()).await?;
                if let Some(started) = desc.recent_actions().pop() {
                    ensure!(desc.paused() && desc.action_count() == 1);
                    break started;
                }
                sleep(Duration::from_millis(150)).await;
            };
            ensure!(started.workflow_id.starts_with(&case.id));
            let workflow = case
                .client
                .get_workflow_handle::<Item>(&started.workflow_id);
            let result = workflow.get_result(Default::default()).await?;
            ensure!(result == json!({"workflow_id": started.workflow_id, "item": input}));
            Ok::<_, anyhow::Error>(())
        })
        .await;
        schedule.delete(Default::default()).await?;
        ensure!(matches!(schedule.describe(Default::default()).await,
            Err(ScheduleError::Rpc(status)) if status.code() == Code::NotFound));
        check.context("schedule verification timed out")?
    })
    .await
}
