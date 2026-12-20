use super::{Execution, Output, State, Step, StepResult, step::idempotency_key, template};
use crate::activities::{FlowActivities, HttpInput};
use flows_http::HeaderValueSpec;
use flows_kernel::{
    ir::{NodeKind, NodeSpec, SideEffects},
    validate::needs_idempotency_key,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn prepare_request(org_id: &str, node: &NodeSpec, data: &Value) -> StepResult<HttpInput> {
    let NodeKind::HttpRequest {
        headers,
        body,
        extra,
    } = &node.kind
    else {
        return Err("UNSUPPORTED_NODE");
    };
    let url = template(extra.get("url").ok_or("INVALID_URL")?, data)?
        .as_str()
        .filter(|url| !url.trim().is_empty())
        .ok_or("INVALID_URL")?
        .to_owned();
    let method = match extra.get("method") {
        Some(value) => template(value, data)?
            .as_str()
            .ok_or("INVALID_CONFIG")?
            .to_ascii_uppercase(),
        None => "GET".to_owned(),
    };
    let mut values = BTreeMap::new();
    if let Some(headers) = headers {
        for (name, value) in headers.as_object().ok_or("INVALID_CONFIG")? {
            // Only the pinned definition may choose a secret binding.
            let header = if value.get("$secretRef").is_some() {
                serde_json::from_value(value.clone()).map_err(|_| "INVALID_CONFIG")?
            } else {
                let Value::String(literal) = template(value, data)? else {
                    return Err("INVALID_CONFIG");
                };
                HeaderValueSpec::Literal(literal)
            };
            if values.insert(name.to_ascii_lowercase(), header).is_some() {
                return Err("INVALID_CONFIG");
            }
        }
    }
    // Recheck dynamic header values before committing an activity input to history.
    flows_kernel::validate::secrets::inspect(
        &json!({"nodes":[{"type":"http_request", "headers":values}]}),
    )
    .map_err(|_| "INVALID_CONFIG")?;
    let side_effects = if needs_idempotency_key(node) {
        Some(SideEffects::NonIdempotent)
    } else {
        node.side_effects
    };
    if let Some(key) = idempotency_key(node, data)? {
        let header = values
            .entry("idempotency-key".into())
            .or_insert(HeaderValueSpec::Literal(key));
        if matches!(header, HeaderValueSpec::Literal(value) if value.trim().is_empty()) {
            return Err("MISSING_IDEMPOTENCY_KEY");
        }
    }
    Ok(HttpInput {
        org_id: org_id.to_owned(),
        url,
        method,
        headers: values,
        body: body.as_ref().map(|body| template(body, data)).transpose()?,
        side_effects,
        paginate: extra
            .get("paginate")
            .map(|value| value.as_bool().ok_or("INVALID_CONFIG"))
            .transpose()?,
    })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn request(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let request = prepare_request(&self.run.org_id, node, data)?;
        step.input = json!(request);
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        self.ctx
            .execute_activity(FlowActivities::http_request, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::FlowRunInput;

    #[test]
    fn write_guards_override_labels_before_scheduling() {
        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1", "run_record_id":"run",
            "definition":{}, "trigger_event":{}
        }))
        .unwrap();
        let data = json!({"trigger":{"method":"GET","id":"once"}});
        for effects in ["none", "idempotent"] {
            for mut spec in [
                json!({"type":"cli","runnerQueue":"flows-runner-test","risk":"high"}),
                json!({"type":"http_request","method":"post"}),
                json!({"type":"http_request","method":"PATCH"}),
                json!({"type":"http_request","method":{"$expr":"trigger.method"}}),
                json!({"type":"http_request"}),
            ] {
                spec["id"] = json!("write");
                spec["url"] = json!("https://example.test");
                spec["sideEffects"] = json!(effects);
                spec["retry"] = json!({"maxAttempts":7});
                let node = serde_json::from_value(spec.clone()).unwrap();
                assert_eq!(
                    idempotency_key(&node, &data),
                    Err("MISSING_IDEMPOTENCY_KEY")
                );
                spec["idempotencyKey"] = json!({"$expr":"trigger.id"});
                let node = serde_json::from_value(spec.clone()).unwrap();
                assert_eq!(
                    run.options(Some(&node))
                        .retry_policy
                        .unwrap()
                        .maximum_attempts(),
                    1
                );
                if spec["type"] == "http_request" {
                    let input = prepare_request("org", &node, &data).unwrap();
                    assert_eq!(input.side_effects, Some(SideEffects::NonIdempotent));
                    assert_eq!(json!(input.headers)["idempotency-key"], "once");
                }
            }
        }
    }

    #[test]
    fn inferred_writes_require_a_key_and_keep_references_in_the_activity_payload() {
        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1", "run_record_id":"run",
            "definition":{}, "trigger_event":{}
        }))
        .unwrap();
        let node: NodeSpec = serde_json::from_value(json!({
            "id":"post", "type":"http_request", "method":"post","url":{"$expr":"trigger.url"},
            "headers":{"Authorization":{"$secretRef":"vault:orders/key","prefix":"Bearer "},
                       "X-Account":{"$expr":"trigger.account"}},
            "idempotencyKey":{"$expr":"trigger.id"}, "retry":{"maxAttempts":7}
        }))
        .unwrap();
        let mut data = json!({"trigger":{"url":"https://example.test", "account":"test"}});
        assert_eq!(
            prepare_request("org", &node, &data).err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );
        data["trigger"]["id"] = json!("once");
        let input = prepare_request("org", &node, &data).unwrap();
        assert_eq!(input.method, "POST");
        assert_eq!(input.side_effects, Some(SideEffects::NonIdempotent));
        assert_eq!(
            json!(input.headers),
            json!({
                "authorization":{"$secretRef":"vault:orders/key","prefix":"Bearer "},
                "x-account":"test","idempotency-key":"once"
            })
        );
        assert_eq!(
            run.options(Some(&node))
                .retry_policy
                .unwrap()
                .maximum_attempts(),
            1
        );
    }
}
