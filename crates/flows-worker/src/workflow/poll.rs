use std::time::Duration;

use temporalio_common::RetryPolicy;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ActivityOptions, ApplicationFailure, WorkflowContext, WorkflowContextView, WorkflowResult,
    WorkflowTermination,
};

use crate::activities::{FlowActivities, PollTickInput, PollTickOutput};

#[workflow]
#[derive(Default)]
pub struct FlowPollTick {
    input: Option<PollTickInput>,
}

#[workflow_methods]
impl FlowPollTick {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: PollTickInput) -> Self {
        Self { input: Some(input) }
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<PollTickOutput> {
        let input = ctx.state_mut(|s| s.input.take()).ok_or_else(|| {
            WorkflowTermination::from(ApplicationFailure::non_retryable("POLL_INVALID_CONFIG"))
        })?;
        let policy = RetryPolicy::builder()
            .maximum_attempts(4)
            .initial_interval(Duration::from_secs(2))
            .backoff_coefficient(2.0)
            .maybe_maximum_interval(Some(Duration::from_secs(30)))
            .build();
        let options = ActivityOptions::with_start_to_close_timeout(Duration::from_secs(60))
            .retry_policy(policy)
            .build();
        ctx.execute_activity(FlowActivities::execute_poll_tick, input, options)
            .await
            .map_err(|err| {
                WorkflowTermination::from(ApplicationFailure::non_retryable(err.to_string()))
            })
    }
}
