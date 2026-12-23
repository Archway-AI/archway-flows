use std::{collections::VecDeque, sync::Arc, time::Duration};

use flows_kernel::{
    canonical::canonical_digest,
    filter::{FilterNode, ValidatedFilter},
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
    #[serde(default, alias = "eventId", skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(alias = "eventName")]
    pub event_name: String,
    #[serde(default, alias = "correlationKey")]
    pub correlation_key: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

const MAX_EVENTS: usize = 64;
const MAX_SEEN_EVENTS: usize = 256;

#[derive(Default)]
pub(super) struct EventInbox {
    pending: VecDeque<ConnectionsEventSignal>,
    seen: VecDeque<String>,
    holds: Vec<Arc<EventMatch>>,
}

impl EventInbox {
    pub(super) fn receive(&mut self, signal: ConnectionsEventSignal) {
        let identity = match signal
            .event_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
        {
            Some(id) => json!(id),
            None => json!([signal.event_name, signal.correlation_key, signal.payload]),
        };
        let Ok(digest) = canonical_digest("archway.flows.event.v1", &identity) else {
            return;
        };
        if self.seen.contains(&digest) {
            return;
        }
        if self.seen.len() == MAX_SEEN_EVENTS {
            self.seen.pop_front();
        }
        self.seen.push_back(digest);

        if self.pending.len() == MAX_EVENTS {
            let Some(index) = self.eviction_index(&signal) else {
                return;
            };
            self.pending.remove(index);
        }
        self.pending.push_back(signal);
    }

    fn eviction_index(&self, incoming: &ConnectionsEventSignal) -> Option<usize> {
        let mut waiting: Vec<_> = self.holds.iter().collect();
        let mut spare = None;
        for (i, event) in self.pending.iter().enumerate() {
            if let Some(index) = waiting.iter().position(|hold| hold.matches(event)) {
                waiting.remove(index);
            } else if self.holds.iter().any(|hold| hold.matches(event)) {
                spare = Some(i);
            } else {
                return Some(i);
            }
        }
        spare.filter(|_| waiting.iter().any(|hold| hold.matches(incoming)))
    }

    fn take(&mut self, expected: &EventMatch) -> Option<ConnectionsEventSignal> {
        let index = self
            .pending
            .iter()
            .position(|event| expected.matches(event))?;
        self.pending.remove(index)
    }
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
        if ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) {
            step.record(ctx, "waiting", "waiting", &Value::Null, None)
                .await?;
        }
        let timer = TimerOptions::builder(delay)
            .cancellation_token(step.cancel.clone())
            .build();
        let outcome = ctx.timer(timer).await;
        ctx.state_mut(|s| s.flow_mut().mark_workflow_task_yield());
        if outcome == TimerResult::Cancelled {
            return Err("CANCELLED");
        }
    }
    Ok(Output::out(json!({"waited": !delay.is_zero()})))
}

struct EventMatch {
    name: String,
    key: Option<String>,
    filter: Option<ValidatedFilter>,
}

impl EventMatch {
    fn new(name: String, key: Option<String>, filter: Option<&FilterNode>) -> StepResult<Self> {
        let filter = filter
            .map(ValidatedFilter::new)
            .transpose()
            .map_err(|_| "INVALID_FILTER")?;
        Ok(Self { name, key, filter })
    }

    fn matches(&self, signal: &ConnectionsEventSignal) -> bool {
        if self.name != signal.event_name
            || (self.key.is_some() && self.key != signal.correlation_key)
        {
            return false;
        }
        let Some(filter) = &self.filter else {
            return true;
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
        filter.matches(&Value::Object(fields))
    }
}

async fn wait_for_matching_event(
    ctx: &WorkflowContext<impl State>,
    expected: &EventMatch,
    cancel: WorkflowCancellationToken,
) -> StepResult<ConnectionsEventSignal> {
    loop {
        if let Some(signal) = ctx.state_mut(|state| state.flow_mut().events.take(expected)) {
            return Ok(signal);
        }
        let options = WaitConditionOptions::builder()
            .cancellation_token(cancel.clone())
            .build();
        let waited = ctx
            .wait_condition_with_options(
                |state| {
                    state
                        .flow()
                        .events
                        .pending
                        .iter()
                        .any(|signal| expected.matches(signal))
                },
                options,
            )
            .await;
        ctx.state_mut(|s| s.flow_mut().mark_workflow_task_yield());
        waited.map_err(|_| "CANCELLED")?;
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
    let expected = Arc::new(EventMatch::new(
        field(config.get("eventName").ok_or("INVALID_HOLD")?)?,
        config.get("correlationKey").map(field).transpose()?,
        filter,
    )?);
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
    if ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) {
        step.record(ctx, "waiting", "waiting", &Value::Null, None)
            .await?;
    }
    let expiry = ctx.timer(
        TimerOptions::builder(Duration::from_secs(timeout))
            .cancellation_token(step.cancel.clone())
            .build(),
    );
    tokio::pin!(expiry);
    ctx.state_mut(|state| state.flow_mut().events.holds.push(expected.clone()));
    let outcome = tokio::select! {
        biased;
        event = wait_for_matching_event(ctx, &expected, step.cancel.clone()) => {
            expiry.cancel();
            event.map(|signal| Output {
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
    };
    ctx.state_mut(|state| {
        state
            .flow_mut()
            .events
            .holds
            .retain(|hold| !Arc::ptr_eq(hold, &expected));
    });
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::FlowRun;

    fn run() -> FlowRun {
        FlowRun {
            org_id: Some("ours".into()),
            ..FlowRun::default()
        }
    }

    fn signal(id: Option<&str>, key: &str, amount: Value) -> ConnectionsEventSignal {
        serde_json::from_value(json!({
            "orgId":"ours", "eventId":id, "eventName":"paid", "correlationKey":key,
            "payload":{"amount":amount}
        }))
        .unwrap()
    }

    #[test]
    fn replayed_ids_do_not_satisfy_later_holds() {
        let mut run = run();
        let paid = EventMatch::new("paid".into(), None, None).unwrap();
        let mut wrong_org = signal(Some("one"), "A", json!(1));
        wrong_org.org_id = Some("theirs".into());
        run.receive_event(wrong_org);
        run.receive_event(signal(Some("one"), "A", json!(1)));
        run.receive_event(signal(Some("one"), "A", json!(2)));
        assert_eq!(run.events.take(&paid).unwrap().payload["amount"], 1);
        run.receive_event(signal(Some("one"), "A", json!(1)));
        assert!(run.events.take(&paid).is_none());
        run.receive_event(signal(Some("two"), "A", json!(1)));
        assert_eq!(
            run.events.take(&paid).unwrap().event_id.as_deref(),
            Some("two")
        );
    }

    #[test]
    fn legacy_events_use_canonical_content_while_distinct_keys_and_names_survive() {
        let mut run = run();
        run.receive_event(signal(None, "A", json!(1)));
        run.receive_event(signal(None, "A", json!(1.0)));
        run.receive_event(signal(Some("  "), "A", json!(1)));
        run.receive_event(signal(None, "B", json!(1)));
        let mut other = signal(None, "A", json!(1));
        other.event_name = "verified".into();
        run.receive_event(other);
        assert_eq!(run.events.pending.len(), 3);
    }

    #[test]
    fn seen_ids_outlive_eviction_but_are_bounded() {
        let mut run = run();
        for n in 0..=256 {
            run.receive_event(signal(Some(&n.to_string()), "A", json!(n)));
        }
        run.receive_event(signal(Some("1"), "A", json!(1)));
        assert_eq!(run.events.pending.len(), 64);
        assert_eq!(run.events.pending.back().unwrap().payload["amount"], 256);
        run.receive_event(signal(Some("0"), "A", json!(0)));
        assert_eq!(run.events.pending.back().unwrap().payload["amount"], 0);
    }

    #[test]
    fn active_holds_survive_wrong_key_and_wrong_type_floods() {
        let mut run = run();
        let filter = FilterNode::Gt {
            path: "payload.amount".into(),
            value: 0.into(),
        };
        for key in ["A", "B"] {
            run.events.holds.push(Arc::new(
                EventMatch::new("paid".into(), Some(key.into()), Some(&filter)).unwrap(),
            ));
            run.receive_event(signal(None, key, json!(1)));
        }
        for i in 0..65 {
            run.receive_event(signal(None, "C", json!(i)));
            run.receive_event(signal(None, "A", json!(i.to_string())));
        }
        assert_eq!(run.events.pending.len(), 64);
        assert_eq!(run.events.pending[0].correlation_key.as_deref(), Some("A"));
        assert_eq!(run.events.pending[1].correlation_key.as_deref(), Some("B"));
    }

    #[test]
    fn malformed_hold_fails_before_any_event_arrives() {
        let filter = FilterNode::And { children: vec![] };
        assert_eq!(
            EventMatch::new("paid".into(), None, Some(&filter)).err(),
            Some("INVALID_FILTER")
        );
    }

    #[test]
    fn incompatible_payload_is_skipped_for_this_hold_only() {
        let mut run = run();
        let filter = FilterNode::Gt {
            path: "amount".into(),
            value: 0.into(),
        };
        let paid = EventMatch::new("paid".into(), None, Some(&filter)).unwrap();
        run.receive_event(signal(None, "A", json!("bad")));
        run.receive_event(signal(None, "A", json!(10)));
        assert_eq!(run.events.take(&paid).unwrap().payload["amount"], 10);
        assert!(run.events.take(&paid).is_none());
        let any = EventMatch::new("paid".into(), None, None).unwrap();
        assert_eq!(run.events.take(&any).unwrap().payload["amount"], "bad");
    }

    #[test]
    fn one_busy_hold_cannot_starve_another() {
        let mut run = run();
        let paid =
            |key: &str| Arc::new(EventMatch::new("paid".into(), Some(key.into()), None).unwrap());
        let a = paid("A");
        let b = paid("B");
        run.events.holds.extend([a.clone(), b.clone()]);
        for n in 0..64 {
            run.receive_event(signal(None, "A", json!(n)));
        }
        run.receive_event(signal(None, "C", json!(64)));
        run.receive_event(signal(None, "B", json!(65)));
        assert_eq!(run.events.pending.len(), 64);
        assert_eq!(run.events.take(&a).unwrap().payload["amount"], 0);
        assert_eq!(run.events.take(&b).unwrap().payload["amount"], 65);
        assert!(run.events.take(&paid("C")).is_none());
    }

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
