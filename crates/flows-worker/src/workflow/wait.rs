use std::time::Duration;

use flows_kernel::{
    filter::{FilterNode, evaluate_filter},
    ir::Config,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::{
    CancellableFuture, TimerOptions, TimerResult, WaitConditionOptions, WorkflowCancellationToken,
    WorkflowContext,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::{Output, State, Step, StepResult, template};

#[derive(Serialize, Deserialize)]
pub struct ConnectionsEventSignal {
    #[serde(default, alias = "orgId")]
    pub org_id: Option<String>,
    #[serde(alias = "eventName")]
    pub event_name: String,
    #[serde(default, alias = "correlationKey")]
    pub correlation_key: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

const INVALID_WAIT: &str = "INVALID_WAIT";
// Temporal represents timer intervals in signed nanoseconds.
const MAX_DELAY: Duration = Duration::from_nanos(i64::MAX as u64);

fn duration(config: &Config, data: &Value, now: Option<OffsetDateTime>) -> StepResult<Duration> {
    let delay = match (config.get("durationSec"), config.get("waitUntil")) {
        (Some(seconds), None) => {
            let seconds = template(seconds, data)
                .map_err(|_| INVALID_WAIT)?
                .as_f64()
                .filter(|s| *s >= 0.0 && s.fract() == 0.0)
                .ok_or(INVALID_WAIT)?;
            Duration::try_from_secs_f64(seconds).map_err(|_| INVALID_WAIT)?
        }
        (None, Some(until)) => {
            let until = template(until, data).map_err(|_| INVALID_WAIT)?;
            let target = OffsetDateTime::parse(until.as_str().ok_or(INVALID_WAIT)?, &Rfc3339)
                .map_err(|_| INVALID_WAIT)?;
            Duration::try_from(target - now.ok_or(INVALID_WAIT)?).unwrap_or_default()
        }
        _ => return Err(INVALID_WAIT),
    };
    if delay > MAX_DELAY {
        return Err(INVALID_WAIT);
    }
    Ok(delay)
}

pub(super) async fn delay(
    ctx: &WorkflowContext<impl State>,
    config: &Config,
    data: &Value,
    step: &mut Step<'_>,
) -> StepResult<Output> {
    let delay = duration(config, data, ctx.workflow_time().map(OffsetDateTime::from))?;
    step.input = json!(config);
    if !delay.is_zero() {
        let timer = TimerOptions::builder(delay)
            .cancellation_token(step.cancel.clone())
            .build();
        if ctx.timer(timer).await == TimerResult::Cancelled {
            return Err("CANCELLED");
        }
    }
    Ok(Output::out(json!({"waited": !delay.is_zero()})))
}

struct EventMatch<'a> {
    name: String,
    key: Option<String>,
    filter: Option<&'a FilterNode>,
}

impl EventMatch<'_> {
    fn matches(&self, signal: &ConnectionsEventSignal) -> StepResult<bool> {
        if self.name != signal.event_name
            || (self.key.is_some() && self.key != signal.correlation_key)
        {
            return Ok(false);
        }
        let Some(filter) = self.filter else {
            return Ok(true);
        };
        let mut fields = signal.payload.as_object().cloned().unwrap_or_default();
        fields.insert("payload".into(), signal.payload.clone());
        fields.insert("event".into(), json!(signal));
        for key in ["event_name", "eventName"] {
            fields.insert(key.into(), json!(signal.event_name));
        }
        for key in ["correlation_key", "correlationKey"] {
            fields.insert(key.into(), json!(signal.correlation_key));
        }
        evaluate_filter(filter, &Value::Object(fields)).map_err(|_| "INVALID_FILTER")
    }
}

async fn wait_for_matching_event(
    ctx: &WorkflowContext<impl State>,
    expected: &EventMatch<'_>,
    cancel: WorkflowCancellationToken,
) -> StepResult<ConnectionsEventSignal> {
    loop {
        if let Some(signal) = ctx.state_mut(|state| {
            let events = &mut state.flow_mut().events;
            for i in 0..events.len() {
                match expected.matches(&events[i]) {
                    Ok(false) => continue,
                    Ok(true) => return Ok(events.remove(i)),
                    Err(e) => return Err(e),
                }
            }
            Ok(None)
        })? {
            return Ok(signal);
        }
        let options = WaitConditionOptions::builder()
            .cancellation_token(cancel.clone())
            .build();
        ctx.wait_condition_with_options(
            |state| {
                state
                    .flow()
                    .events
                    .iter()
                    .any(|signal| !matches!(expected.matches(signal), Ok(false)))
            },
            options,
        )
        .await
        .map_err(|_| "CANCELLED")?;
    }
}

pub(super) async fn hold(
    ctx: &WorkflowContext<impl State>,
    config: &Config,
    filter: Option<&FilterNode>,
    data: &Value,
    step: &mut Step<'_>,
) -> StepResult<Output> {
    let field = |v: &Value| {
        template(v, data)?
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or("INVALID_HOLD")
    };
    let expected = EventMatch {
        name: field(config.get("eventName").ok_or("INVALID_HOLD")?)?,
        key: config.get("correlationKey").map(field).transpose()?,
        filter,
    };
    let timeout = match config.get("timeoutSec") {
        Some(value) => value
            .as_u64()
            .filter(|n| (1..=604800).contains(n))
            .ok_or("INVALID_EXPIRY")?,
        None => 86400,
    };
    step.input = json!({
        "eventName": expected.name,
        "correlationKey": expected.key,
        "timeoutSec": timeout,
        "filter": filter,
    });
    let expiry = ctx.timer(
        TimerOptions::builder(Duration::from_secs(timeout))
            .cancellation_token(step.cancel.clone())
            .build(),
    );
    tokio::pin!(expiry);
    tokio::select! {
        biased;
        event = wait_for_matching_event(ctx, &expected, step.cancel.clone()) => {
            expiry.cancel();
            let signal = event?;
            Ok(Output {
                port: "matched".into(),
                value: json!({
                    "matched": true,
                    "eventName": signal.event_name,
                    "correlationKey": signal.correlation_key,
                    "payload": signal.payload,
                }),
            })
        }
        elapsed = &mut expiry => match elapsed {
            TimerResult::Cancelled => Err("CANCELLED"),
            TimerResult::Fired => Ok(Output {
                port: "timeout".into(),
                value: json!({"matched": false, "timedOut": true, "eventName": expected.name}),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn from_epoch(config: Value) -> StepResult<Duration> {
        duration(
            config.as_object().unwrap(),
            &json!({"trigger":{"seconds":3.0,"at":"1970-01-01T01:00:01.250+01:00"}}),
            Some(OffsetDateTime::UNIX_EPOCH),
        )
    }

    #[test]
    fn relative_and_absolute_waits_use_workflow_time() {
        for config in [
            json!({"durationSec":0}),
            json!({"waitUntil":"1970-01-01T00:00:00Z"}),
            json!({"waitUntil":"1969-12-31T23:59:59Z"}),
        ] {
            assert_eq!(from_epoch(config), Ok(Duration::ZERO));
        }
        assert_eq!(
            from_epoch(json!({"durationSec":{"$expr":"trigger.seconds"}})),
            Ok(Duration::from_secs(3))
        );
        assert_eq!(
            from_epoch(json!({"waitUntil":{"$expr":"trigger.at"}})),
            Ok(Duration::from_millis(1250))
        );
    }

    #[test]
    fn rejects_ambiguous_invalid_and_unrepresentable_timers() {
        for config in [
            json!({}),
            json!({"durationSec":1,"waitUntil":"1970-01-01T00:00:00Z"}),
            json!({"durationSec":-1}),
            json!({"durationSec":1.2}),
            json!({"durationSec":"1"}),
            json!({"durationSec":{"$expr":"trigger.missing"}}),
            json!({"durationSec":u64::MAX}),
            json!({"waitUntil":5}),
            json!({"waitUntil":"1970-01-01"}),
        ] {
            assert_eq!(from_epoch(config), Err("INVALID_WAIT"));
        }
    }
}
