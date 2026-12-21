use super::{FlowRun, FlowRunInput};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConsentWithdrawalSignal {
    #[serde(default, alias = "orgId")]
    pub org_id: Option<String>,
    #[serde(alias = "personKey")]
    pub person_key: String,
    #[serde(default, alias = "eventId", skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub(super) fn event_person(event: &serde_json::Value) -> Option<String> {
    fn nonempty(s: &str) -> Option<&str> {
        let s = s.trim();
        (!s.is_empty()).then_some(s)
    }
    for source in [event, &event["identity"], &event["payload"]] {
        for name in [
            "person_key",
            "personKey",
            "userId",
            "user_id",
            "anonymousId",
            "anonymous_id",
        ] {
            if let Some(key) = source[name].as_str().and_then(nonempty) {
                return Some(key.to_owned());
            }
        }
    }
    None
}

impl FlowRunInput {
    pub(super) fn person(&self) -> Option<String> {
        fn nonempty(s: &str) -> Option<&str> {
            let s = s.trim();
            (!s.is_empty()).then_some(s)
        }
        if let Some(key) = self.person_key.as_deref().and_then(nonempty) {
            return Some(key.to_owned());
        }
        event_person(&self.trigger_event)
    }
}

impl FlowRun {
    pub(super) fn withdraw(&mut self, signal: ConsentWithdrawalSignal) {
        if self.cancel_on_withdrawal
            && signal
                .org_id
                .as_ref()
                .is_some_and(|org| !org.trim().is_empty())
            && signal.org_id == self.org_id
            && !signal.person_key.trim().is_empty()
            && self.person_key.as_deref() == Some(signal.person_key.trim())
        {
            self.consent_withdrawn = true;
            if let Some(cancel) = &self.consent_cancel {
                cancel.cancel();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use temporalio_sdk::WorkflowCancellationToken;

    #[test]
    fn person_selection_and_withdrawal_require_matching_identity_and_opt_in() {
        let mut input: FlowRunInput = serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1", "run_record_id":"run",
            "definition":{}, "person_key":" override ",
            "trigger_event":{"person_key":" ", "anonymousId":"top", "payload":{"personKey":"nested"}}
        })).unwrap();
        assert_eq!(input.person().as_deref(), Some("override"));
        input.person_key = None;
        assert_eq!(input.person().as_deref(), Some("top"));
        input.trigger_event["anonymousId"] = json!(null);
        let parent = WorkflowCancellationToken::new();
        let child = parent.child_token();
        let mut run = FlowRun {
            org_id: Some(input.org_id.clone()),
            person_key: input.person(),
            consent_cancel: Some(child.clone()),
            ..FlowRun::default()
        };
        for (enabled, org, person) in [
            (false, "org", "nested"),
            (true, "", "nested"),
            (true, "other", "nested"),
            (true, "org", "wrong"),
            (true, "org", ""),
            (true, "org", "nested"),
        ] {
            run.cancel_on_withdrawal = enabled;
            run.withdraw(serde_json::from_value(json!({"orgId":org, "personKey":person})).unwrap());
            assert_eq!(
                run.consent_withdrawn,
                enabled && org == "org" && person == "nested"
            );
            assert_eq!(child.is_cancelled(), run.consent_withdrawn);
            assert!(!parent.is_cancelled());
        }
    }
}
