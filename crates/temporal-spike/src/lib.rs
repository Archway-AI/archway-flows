//! Real Temporal workflows with local, side-effect-free provider fixtures.
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_common::ActivityDefinition;
use temporalio_macros::{activities, workflow, workflow_methods};
use temporalio_sdk::{
    ActivityOptions, CancellableFuture, ChildWorkflowOptions, SyncWorkflowContext, TimerResult,
    WorkflowContext, WorkflowResult, WorkflowTermination,
    activities::{ActivityContext, ActivityError},
};

pub struct Fixtures(pub Arc<AtomicUsize>);

#[activities]
impl Fixtures {
    #[activity]
    pub async fn count(self: Arc<Self>, _ctx: ActivityContext) -> Result<usize, ActivityError> {
        Ok(self.0.fetch_add(1, Ordering::SeqCst) + 1)
    }

    #[activity(name = "connect.shopify_get_order")]
    pub async fn order(_ctx: ActivityContext, input: Value) -> Result<Value, ActivityError> {
        Ok(json!({"order_id": input["input"]["id"], "total": 42}))
    }

    #[activity(name = "ledger.create_action")]
    pub async fn action(_ctx: ActivityContext, input: Value) -> Result<Value, ActivityError> {
        let order = &input["steps"]["lookup"]["output"];
        Ok(json!({
            "kind": input["input"]["kind"],
            "subject": order["order_id"],
            "amount": order["total"]
        }))
    }
}

#[workflow]
#[derive(Default)]
pub struct CountOnce {
    released: bool,
}

#[workflow_methods]
impl CountOnce {
    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<usize> {
        let count = ctx
            .execute_activity(
                Fixtures::count,
                (),
                ActivityOptions::start_to_close_timeout(Duration::from_secs(5)),
            )
            .await?;
        ctx.wait_condition(|s| s.released).await?;
        Ok(count)
    }

    #[signal]
    pub fn release(&mut self, _ctx: &mut SyncWorkflowContext<Self>) {
        self.released = true;
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Approval {
    pub decision: String,
    pub approver: String,
    pub warrant_id: String,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub enum Outcome {
    Approved(Approval),
    Expired,
}

#[workflow]
#[derive(Default)]
pub struct ApprovalGate {
    approval: Option<Approval>,
}

#[workflow_methods]
impl ApprovalGate {
    #[signal(name = "approval_decision")]
    pub fn decide(&mut self, _ctx: &mut SyncWorkflowContext<Self>, approval: Approval) {
        if approval.decision == "approved" {
            self.approval.get_or_insert(approval);
        }
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>, ttl: Duration) -> WorkflowResult<Outcome> {
        let timer = ctx.timer(ttl);
        tokio::pin!(timer);
        tokio::select! {
            biased;
            ready = ctx.wait_condition(|s| s.approval.is_some()) => {
                ready?;
                timer.cancel();
                Ok(Outcome::Approved(ctx.state_mut(|s| s.approval.take().unwrap())))
            }
            result = &mut timer => match result {
                TimerResult::Fired => Ok(Outcome::Expired),
                TimerResult::Cancelled => Err(WorkflowTermination::cancelled()),
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Step {
    pub step_id: String,
    pub activity_name: String,
    pub input: Value,
}

struct JsonActivity(String);

impl ActivityDefinition for JsonActivity {
    type Input = Value;
    type Output = Value;

    fn name(&self) -> &str {
        &self.0
    }
}

#[workflow]
#[derive(Default)]
pub struct Pipeline;

#[workflow_methods]
impl Pipeline {
    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>, plan: Vec<Step>) -> WorkflowResult<Value> {
        let mut steps = json!({});
        for step in plan {
            let args = json!({"input": step.input, "steps": steps});
            let output = ctx
                .execute_activity(
                    JsonActivity(step.activity_name),
                    args,
                    ActivityOptions::start_to_close_timeout(Duration::from_secs(5)),
                )
                .await?;
            steps[step.step_id] = json!({"output": output});
        }
        Ok(steps)
    }
}

#[workflow]
#[derive(Default)]
pub struct Item;

#[workflow_methods]
impl Item {
    #[run(name = "SpikeItem")]
    pub async fn run(ctx: &mut WorkflowContext<Self>, item: Value) -> WorkflowResult<Value> {
        Ok(json!({"workflow_id": ctx.workflow_id(), "item": item}))
    }
}

#[workflow]
#[derive(Default)]
pub struct Batch;

#[workflow_methods]
impl Batch {
    #[run]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        items: Vec<Value>,
    ) -> WorkflowResult<Vec<Value>> {
        let mut results = Vec::with_capacity(items.len());
        for (idx, item) in items.into_iter().enumerate() {
            let id = format!("{}:item:{idx}", ctx.workflow_id());
            let child = ctx
                .start_child_workflow(Item::run, item, ChildWorkflowOptions::workflow_id(id))
                .await?;
            results.push(child.result());
        }
        Ok(join_all(results)
            .await
            .into_iter()
            .collect::<Result<_, _>>()?)
    }
}
