use super::{
    Execution, Output, State, Step, StepResult,
    step::{
        LOCAL_READ_TIMEOUT, local_activity_timeout, reconcile_local_payload,
        within_local_read_limits,
    },
    template,
};
use crate::{
    activities::{FlowActivities, HttpInput},
    secrets::parse_connect_secret_ref,
};
use flows_http::{HeaderValueSpec, PaginationMode};
use flows_kernel::{
    expr::TriggerIdentityContext,
    ir::{NodeKind, NodeSpec, SideEffects},
    validate::needs_idempotency_key,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};
use temporalio_common::RetryPolicy;
use temporalio_sdk::{ActivityOptions, LocalActivityOptions};

const LOCAL_HTTP_READ_V1_PATCH: &str = "flows-local-http-read-v1";
pub(crate) const HTTP_SHADOW_SIMULATED_V1_PATCH: &str = "flows-http-shadow-simulated-v1";
pub(crate) const HTTP_SHADOW_BLOB_PROVENANCE_V1_PATCH: &str =
    "flows-http-shadow-blob-provenance-v1";
pub(crate) const HTTP_SHADOW_BLOB_ACTIVITY_CONTRACT_V2_PATCH: &str =
    "flows-http-shadow-blob-activity-contract-v2";

/// Detects worker-produced `ShadowSink::sink_http_mutation` envelopes.
/// Live `HttpInput::execute` responses ALWAYS wrap upstream HTTP responses under
/// `{"status", "headers", "trace", "body"}` (where `trace` is a worker-built `ResponseTrace`),
/// so an upstream HTTP server can NEVER set top-level `shadow`/`simulated` or
/// `trace.shadow`/`trace.simulated`.
pub(super) fn is_worker_shadow_http_output(value: &Value) -> bool {
    value.get("shadow").and_then(Value::as_bool) == Some(true)
        && value.get("simulated").and_then(Value::as_bool) == Some(true)
        && value
            .get("trace")
            .and_then(|trace| trace.get("shadow"))
            .and_then(Value::as_bool)
            == Some(true)
        && value
            .get("trace")
            .and_then(|trace| trace.get("simulated"))
            .and_then(Value::as_bool)
            == Some(true)
}

/// Detects worker-tagged externalized shadow HTTP `$blobRef` envelopes produced ONLY by
/// `activities::tag_shadow_externalized_http_output`. Live externalized HTTP responses
/// return pure `{ "$blobRef": { ... } }` (1 key) and can never forge this shape.
pub(super) fn is_worker_shadow_externalized_http_output(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| {
        obj.len() == 4
            && obj.get("$blobRef").is_some_and(Value::is_object)
            && is_worker_shadow_http_output(value)
            && obj
                .get("trace")
                .and_then(Value::as_object)
                .is_some_and(|trace| trace.len() == 2)
    })
}

pub(super) fn apply_http_shadow_provenance(
    step: &mut Step<'_>,
    output: &mut Value,
    inline_patched: impl FnOnce() -> bool,
    blob_patched: impl FnOnce() -> bool,
) {
    if is_worker_shadow_externalized_http_output(output) {
        if blob_patched() {
            if let Some(obj) = output.as_object_mut() {
                obj.remove("shadow");
                obj.remove("simulated");
                obj.remove("trace");
            }
            step.set_simulated(true);
        }
        return;
    }
    if is_worker_shadow_http_output(output) && inline_patched() {
        step.set_simulated(true);
    }
}

fn eligible_local_http_read(
    node: &NodeSpec,
    request: &HttpInput,
    local_timeout: Duration,
    options: &ActivityOptions,
) -> bool {
    matches!(request.method.as_str(), "GET" | "HEAD" | "OPTIONS")
        && request.side_effects == Some(SideEffects::None)
        && !needs_idempotency_key(node)
        && node.retry.is_none()
        && request.idempotency_dedupe_scope.is_none()
        && request.paginate != Some(true)
        && !request
            .pagination
            .as_ref()
            .is_some_and(|mode| !matches!(mode, PaginationMode::None))
        && request.max_pages.is_none()
        && within_local_read_limits(local_timeout, options)
}

fn parse_pagination(
    extra: &serde_json::Map<String, Value>,
) -> StepResult<(Option<bool>, Option<PaginationMode>, Option<usize>)> {
    let legacy = extra
        .get("paginate")
        .map(|value| value.as_bool().ok_or("INVALID_CONFIG"))
        .transpose()?;
    let Some(raw) = extra.get("pagination").filter(|value| !value.is_null()) else {
        return Ok((legacy, None, None));
    };
    if legacy.is_some() {
        return Err("INVALID_CONFIG");
    }
    let mut obj = raw.as_object().ok_or("INVALID_CONFIG")?.clone();
    let max_pages = match obj.remove("maxPages") {
        Some(value) => {
            let n = value
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|&v| (1..=10).contains(&v))
                .ok_or("INVALID_CONFIG")?;
            Some(n)
        }
        None => None,
    };
    let mode: PaginationMode =
        serde_json::from_value(Value::Object(obj)).map_err(|_| "INVALID_CONFIG")?;
    mode.validate().map_err(|_| "INVALID_CONFIG")?;
    if matches!(mode, PaginationMode::None) && max_pages.is_some() {
        return Err("INVALID_CONFIG");
    }
    Ok((None, Some(mode), max_pages))
}

#[cfg(test)]
fn prepare_request(
    org_id: &str,
    connect_profile_slug: &str,
    strict_http: bool,
    node: &NodeSpec,
    data: &Value,
) -> StepResult<HttpInput> {
    prepare_request_with_identity(org_id, connect_profile_slug, strict_http, None, node, data)
}

#[cfg(test)]
pub(super) fn prepare_request_with_identity(
    org_id: &str,
    connect_profile_slug: &str,
    strict_http: bool,
    trigger_identity: Option<&TriggerIdentityContext>,
    node: &NodeSpec,
    data: &Value,
) -> StepResult<HttpInput> {
    prepare_request_with_identity_and_ecma(
        org_id,
        connect_profile_slug,
        strict_http,
        trigger_identity,
        node,
        data,
        || true,
    )
}

pub(super) fn prepare_request_with_identity_and_ecma(
    org_id: &str,
    connect_profile_slug: &str,
    strict_http: bool,
    trigger_identity: Option<&TriggerIdentityContext>,
    node: &NodeSpec,
    data: &Value,
    mut use_ecma: impl FnMut() -> bool,
) -> StepResult<HttpInput> {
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
    flows_kernel::validate::secrets::inspect(
        &json!({"nodes":[{"type":"http_request", "headers":values}]}),
    )
    .map_err(|_| "INVALID_CONFIG")?;
    if strict_http {
        if connect_profile_slug.trim().is_empty() {
            return Err("INVALID_CONFIG");
        }
        for spec in values.values() {
            if let HeaderValueSpec::SecretRef { secret_ref, .. } = spec
                && secret_ref.starts_with("connect:")
            {
                let Some((profile, _)) = parse_connect_secret_ref(secret_ref) else {
                    return Err("INVALID_CONFIG");
                };
                if profile != connect_profile_slug {
                    return Err("FORBIDDEN_SECRET_PROFILE");
                }
            }
        }
    }
    let side_effects = if needs_idempotency_key(node) {
        Some(SideEffects::NonIdempotent)
    } else {
        node.side_effects
    };
    let mut ecma_cached: Option<bool> = None;
    let mut check_ecma = || -> bool { *ecma_cached.get_or_insert_with(&mut use_ecma) };
    if let Some(key) = super::step::idempotency_key_with_ecma(node, data, &mut check_ecma)? {
        if strict_http {
            if super::step::trim_step_or_llm_str(&key, &mut check_ecma).is_empty() {
                return Err("MISSING_IDEMPOTENCY_KEY");
            }
            if needs_idempotency_key(node)
                && let Some(flows_kernel::ir::ExprOrString::Expr(expr_spec)) = &node.idempotency_key
            {
                let parsed = flows_kernel::expr::parse_expr(&expr_spec.source)
                    .map_err(|_| "INVALID_IDEMPOTENCY_KEY")?;
                if !parsed.has_resolved_dynamic_identity_in_context(data, trigger_identity) {
                    return Err("MISSING_IDEMPOTENCY_KEY");
                }
            }
            values.insert("idempotency-key".into(), HeaderValueSpec::Literal(key));
        } else {
            let header = values
                .entry("idempotency-key".into())
                .or_insert(HeaderValueSpec::Literal(key));
            if matches!(header, HeaderValueSpec::Literal(value) if super::step::trim_step_or_llm_str(value, &mut check_ecma).is_empty())
            {
                return Err("MISSING_IDEMPOTENCY_KEY");
            }
        }
    }
    let body = body.as_ref().map(|body| template(body, data)).transpose()?;
    let (paginate, pagination, max_pages) = if strict_http {
        let (paginate, pagination, max_pages) = parse_pagination(extra)?;
        let active_pagination = paginate == Some(true)
            || pagination
                .as_ref()
                .is_some_and(|mode| !matches!(mode, PaginationMode::None));
        let body_dependent_head = method == "HEAD"
            && matches!(
                pagination,
                Some(PaginationMode::JsonCursor { .. } | PaginationMode::Offset { .. })
            );
        if (active_pagination
            && (!matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS")
                || !matches!(side_effects, None | Some(SideEffects::None))))
            || body_dependent_head
        {
            return Err("INVALID_CONFIG");
        }
        (paginate, pagination, max_pages)
    } else {
        let paginate = extra
            .get("paginate")
            .map(|value| value.as_bool().ok_or("INVALID_CONFIG"))
            .transpose()?;
        (paginate, None, None)
    };
    Ok(HttpInput {
        org_id: org_id.to_owned(),
        connect_profile_slug: strict_http.then(|| connect_profile_slug.to_owned()),
        url,
        method,
        headers: values,
        body,
        side_effects,
        paginate,
        pagination,
        max_pages,
        idempotency_dedupe_scope: None,
        idempotency_dedupe_key: None,
        idempotency_dedupe_owner: None,
        idempotency_dedupe_deadline_ms: None,
        flow_slug: None,
        run_id: None,
        step_id: None,
        shadow_provenance_envelope: false,
    })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn request(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let (
            strict_http,
            trigger_identity,
            http_key_scope,
            http_dedupe_run_scope,
            http_dedupe_deadline_ms,
        ) = self.ctx.state(|state| {
            let flow = state.flow();
            (
                flow.strict_http_v1,
                flow.trigger_identity.clone(),
                flow.http_key_scope.clone(),
                flow.http_dedupe_run_scope.clone(),
                flow.http_dedupe_deadline_ms,
            )
        });
        let mut request = prepare_request_with_identity_and_ecma(
            &self.run.org_id,
            self.graph.profile,
            strict_http,
            trigger_identity.as_ref(),
            node,
            data,
            || {
                self.ctx
                    .patched(super::step::ECMA_WHITESPACE_STEP_LLM_V1_PATCH)
            },
        )?;
        let mut remaining_dedupe_window: Option<std::time::Duration> = None;
        if strict_http
            && needs_idempotency_key(node)
            && !http_dedupe_run_scope.is_empty()
            && let Some(HeaderValueSpec::Literal(key)) = request.headers.get("idempotency-key")
        {
            if let Some(deadline_ms) = http_dedupe_deadline_ms {
                let now_ms = self
                    .ctx
                    .workflow_time()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| i64::try_from(d.as_millis()).ok());
                if let Some(now_ms) = now_ms {
                    if now_ms >= deadline_ms {
                        return Err("IDEMPOTENCY_WINDOW_EXCEEDED");
                    }
                    remaining_dedupe_window = Some(std::time::Duration::from_millis(
                        (deadline_ms - now_ms) as u64,
                    ));
                }
                request.idempotency_dedupe_deadline_ms = Some(deadline_ms);
            }
            let qualified = super::qualified_http_node_key(&http_key_scope, &node.id);
            let info = self.ctx.info();
            let step_instance = self.scope.id(info.workflow_id(), &node.id, "http");
            request.idempotency_dedupe_scope = Some(http_dedupe_run_scope);
            request.idempotency_dedupe_key =
                Some(super::http_dedupe_sha256_hex(&[&qualified, key]));
            request.idempotency_dedupe_owner = Some(super::http_dedupe_sha256_hex(&[
                info.workflow_id(),
                info.run_id(),
                &step_instance,
                &node.id,
            ]));
        }
        step.input = json!(request);
        request.flow_slug = Some(self.run.flow_slug.clone());
        request.run_id = Some(self.run.run_record_id.clone());
        request.step_id = Some(node.id.clone());
        let shadow_contract_v2 = self
            .ctx
            .patched(HTTP_SHADOW_BLOB_ACTIVITY_CONTRACT_V2_PATCH);
        request.shadow_provenance_envelope = shadow_contract_v2;
        let mut options = self.run.options(Some(node));
        if let Some(remaining) = remaining_dedupe_window {
            let start_to_close = self.run.timeout().min(remaining);
            options.close_timeouts =
                temporalio_sdk::ActivityCloseTimeouts::ScheduleAndStartToClose {
                    schedule_to_close: remaining,
                    start_to_close,
                };
        }
        options.cancellation_token = Some(step.cancel.clone());
        let use_v2_http = strict_http
            && (request.idempotency_dedupe_scope.is_some()
                || request
                    .pagination
                    .as_ref()
                    .is_some_and(|mode| !matches!(mode, PaginationMode::None))
                || request.max_pages.is_some()
                || request.headers.values().any(|v| {
                    matches!(
                        v,
                        HeaderValueSpec::SecretRef { secret_ref, .. }
                            if secret_ref.starts_with("connect:")
                    )
                }));
        let local_timeout = local_activity_timeout(self.run, LOCAL_READ_TIMEOUT);
        let history_length = self.ctx.history_length();
        if eligible_local_http_read(node, &request, local_timeout, &options)
            && self
                .ctx
                .state(|s| s.flow().can_reserve_local_activity(history_length))
            && self.ctx.patched(LOCAL_HTTP_READ_V1_PATCH)
            && let Some(reserved_task) = self
                .ctx
                .state_mut(|s| s.flow_mut().try_reserve_local_activity(history_length))
        {
            let local = LocalActivityOptions::builder()
                .start_to_close_timeout(local_timeout)
                .retry_policy(RetryPolicy::builder().maximum_attempts(1).build())
                .include_arguments_in_marker(false)
                .cancellation_token(step.cancel.clone())
                .build();
            let result = if use_v2_http {
                self.ctx
                    .execute_local_activity(FlowActivities::http_request_v2, request.clone(), local)
                    .await
            } else {
                self.ctx
                    .execute_local_activity(FlowActivities::http_request, request.clone(), local)
                    .await
            };
            match result {
                Ok(mut value) => {
                    reconcile_local_payload(self.ctx, reserved_task, &value)?;
                    apply_http_shadow_provenance(
                        step,
                        &mut value,
                        || self.ctx.patched(HTTP_SHADOW_SIMULATED_V1_PATCH),
                        || {
                            shadow_contract_v2
                                || self.ctx.patched(HTTP_SHADOW_BLOB_PROVENANCE_V1_PATCH)
                        },
                    );
                    return Ok(Output::out(value));
                }
                Err(e) => {
                    self.ctx.state_mut(|s| {
                        s.flow_mut()
                            .reconcile_local_activity_bytes(reserved_task, 0)
                    });
                    if step.cancel.is_cancelled() {
                        return Err("CANCELLED");
                    }
                    let code = step.local_activity_error(self.ctx, e);
                    if !matches!(
                        code,
                        "TIMEOUT"
                            | "REQUEST_FAILED"
                            | "DNS_RESOLUTION_FAILED"
                            | "SECRET_RESOLUTION_UNAVAILABLE"
                            | "TENANT_CONCURRENCY_LIMITED"
                            | "CONNECTOR_RATE_LIMITED"
                    ) {
                        return Err(code);
                    }
                }
            }
        }
        let result = if use_v2_http {
            self.ctx
                .execute_activity(FlowActivities::http_request_v2, request, options)
                .await
        } else {
            self.ctx
                .execute_activity(FlowActivities::http_request, request, options)
                .await
        };
        let mut value = result.map_err(|e| step.activity_error(self.ctx, e))?;
        apply_http_shadow_provenance(
            step,
            &mut value,
            || self.ctx.patched(HTTP_SHADOW_SIMULATED_V1_PATCH),
            || shadow_contract_v2 || self.ctx.patched(HTTP_SHADOW_BLOB_PROVENANCE_V1_PATCH),
        );
        Ok(Output::out(value))
    }
}

#[cfg(test)]
mod tests {
    use super::super::step::idempotency_key;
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
                    let input = prepare_request("org", "primary", true, &node, &data).unwrap();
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
            prepare_request("org", "primary", true, &node, &data).err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );
        data["trigger"]["id"] = json!("once");
        let input = prepare_request("org", "primary", true, &node, &data).unwrap();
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

    #[test]
    fn connect_secret_profile_boundary_and_structured_pagination_are_enforced() {
        let data = json!({});
        let ok_node: NodeSpec = serde_json::from_value(json!({
            "id": "fetch",
            "type": "http_request",
            "method": "GET",
            "url": "https://api.example.test/items",
            "sideEffects": "none",
            "headers": {
                "Authorization": { "$secretRef": "connect:primary/stripe.key", "prefix": "Bearer " }
            },
            "pagination": {
                "mode": "offset",
                "offsetParam": "offset",
                "limitParam": "limit",
                "limit": 25,
                "itemsPath": "items",
                "maxPages": 4
            }
        }))
        .unwrap();
        let input = prepare_request("org", "primary", true, &ok_node, &data).unwrap();
        assert_eq!(input.connect_profile_slug.as_deref(), Some("primary"));
        assert_eq!(input.max_pages, Some(4));
        assert!(matches!(
            input.pagination,
            Some(PaginationMode::Offset { limit: 25, .. })
        ));

        assert_eq!(
            prepare_request("org", "other-profile", true, &ok_node, &data).err(),
            Some("FORBIDDEN_SECRET_PROFILE")
        );

        let post_paginated: NodeSpec = serde_json::from_value(json!({
            "id": "post_pag",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"},
            "pagination": { "mode": "link_header" }
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &post_paginated,
                &json!({"trigger":{"id":"k1"}})
            )
            .err(),
            Some("INVALID_CONFIG")
        );

        // Legacy FlowRun preserves pre-deploy behavior (ignores pagination) with zero patch markers
        let historical_replay = prepare_request(
            "org",
            "primary",
            false,
            &post_paginated,
            &json!({"trigger":{"id":"k1"}}),
        )
        .unwrap();
        assert_eq!(historical_replay.connect_profile_slug, None);
        assert_eq!(historical_replay.pagination, None);
        assert_eq!(historical_replay.max_pages, None);

        let legacy_post: NodeSpec = serde_json::from_value(json!({
            "id": "legacy_post",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"}
        }))
        .unwrap();
        let legacy_input = prepare_request(
            "org",
            "primary",
            false,
            &legacy_post,
            &json!({"trigger":{"id":"k1"}}),
        )
        .unwrap();
        assert_eq!(legacy_input.connect_profile_slug, None);
        assert_eq!(legacy_input.pagination, None);
        assert_eq!(legacy_input.max_pages, None);

        for malformed in [json!("yes"), json!(0), json!(null)] {
            let bad_legacy: NodeSpec = serde_json::from_value(json!({
                "id": "bad_pag",
                "type": "http_request",
                "method": "GET",
                "url": "https://api.example.test/items",
                "paginate": malformed
            }))
            .unwrap();
            assert_eq!(
                prepare_request("org", "primary", false, &bad_legacy, &data).err(),
                Some("INVALID_CONFIG")
            );
        }

        let bad_body_and_paginate: NodeSpec = serde_json::from_value(json!({
            "id": "bad_both",
            "type": "http_request",
            "method": "GET",
            "url": "https://api.example.test/items",
            "body": { "$expr": "len(trigger.missing)" },
            "paginate": "yes"
        }))
        .unwrap();
        assert_eq!(
            prepare_request("org", "primary", false, &bad_body_and_paginate, &data).err(),
            Some("INVALID_EXPRESSION")
        );

        let head_link: NodeSpec = serde_json::from_value(json!({
            "id": "head_link",
            "type": "http_request",
            "method": "HEAD",
            "url": "https://api.example.test/items",
            "pagination": { "mode": "link_header" }
        }))
        .unwrap();
        assert!(prepare_request("org", "primary", true, &head_link, &data).is_ok());

        for bad_head_pag in [
            json!({"mode": "json_cursor", "cursorPath": "next", "queryParam": "cursor"}),
            json!({"mode": "offset", "offsetParam": "offset", "limit": 10, "itemsPath": "items"}),
        ] {
            let head_bad: NodeSpec = serde_json::from_value(json!({
                "id": "head_bad",
                "type": "http_request",
                "method": "HEAD",
                "url": "https://api.example.test/items",
                "pagination": bad_head_pag
            }))
            .unwrap();
            assert_eq!(
                prepare_request("org", "primary", true, &head_bad, &data).err(),
                Some("INVALID_CONFIG")
            );
        }

        let conflict: NodeSpec = serde_json::from_value(json!({
            "id": "conflict",
            "type": "http_request",
            "method": "GET",
            "url": "https://api.example.test/items",
            "paginate": true,
            "pagination": { "mode": "link_header" }
        }))
        .unwrap();
        assert_eq!(
            prepare_request("org", "primary", true, &conflict, &data).err(),
            Some("INVALID_CONFIG")
        );

        let override_header: NodeSpec = serde_json::from_value(json!({
            "id": "post_hdr",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"},
            "headers": {"Idempotency-Key": "constant-stale-header"}
        }))
        .unwrap();
        let strict_overridden = prepare_request(
            "org",
            "primary",
            true,
            &override_header,
            &json!({"trigger": {"id": "evt_dynamic"}}),
        )
        .unwrap();
        assert_eq!(
            json!(strict_overridden.headers)["idempotency-key"],
            "evt_dynamic"
        );
        let legacy_preserved = prepare_request(
            "org",
            "primary",
            false,
            &override_header,
            &json!({"trigger": {"id": "evt_dynamic"}}),
        )
        .unwrap();
        assert_eq!(
            json!(legacy_preserved.headers)["idempotency-key"],
            "constant-stale-header"
        );

        let scheduled_form_key: NodeSpec = serde_json::from_value(json!({
            "id": "post_sched",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat('slug:post_sched:', trigger.submissionId)"}
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &scheduled_form_key,
                &json!({"trigger": {"type": "schedule", "scheduleId": "nightly", "executionId": "sched:org:flow:nightly-1"}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        // Unresolved dynamic segment fails even when another trigger field resolves (concat(trigger.type, ':', trigger.submissionId))
        let partial_unresolved_key: NodeSpec = serde_json::from_value(json!({
            "id": "post_partial",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat(trigger.type, ':', trigger.submissionId)"}
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &partial_unresolved_key,
                &json!({"trigger": {"type": "schedule", "scheduleId": "nightly", "executionId": "sched:org:flow:nightly-1"}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        // Unused coalesce loop branch cannot satisfy runtime loop identity
        let coalesce_unused_loop: NodeSpec = serde_json::from_value(json!({
            "id": "post_coalesce_loop",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "coalesce(trigger.id, loop.item.id)"}
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &coalesce_unused_loop,
                &json!({"trigger": {"id": "evt-01"}, "loop": {"item": {"id": "item-1"}, "index": 0}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        // Null in-loop step ref fails closed even when trigger.id resolves
        let null_step_key: NodeSpec = serde_json::from_value(json!({
            "id": "post_null_step",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat(trigger.id, ':', steps.lookup.output.id)"}
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &null_step_key,
                &json!({"trigger": {"id": "evt-01"}, "loop": {"item": {"id": "item-1"}, "index": 0}, "steps": {"lookup": {"output": {"id": null}}}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        // Resolved in-loop step ref still fails closed without loop identity
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &null_step_key,
                &json!({"trigger": {"id": "evt-01"}, "loop": {"item": {"id": "item-1"}, "index": 0}, "steps": {"lookup": {"output": {"id": "const-1"}}}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        // Resolved numeric transforms (len/int) do not invalidate another resolved dynamic identity
        let len_key_node: NodeSpec = serde_json::from_value(json!({
            "id": "post_len_ok",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat(trigger.event_id, ':', len(trigger.items))"}
        }))
        .unwrap();
        let len_ok = prepare_request(
            "org",
            "primary",
            true,
            &len_key_node,
            &json!({"trigger": {"event_id": "evt-9", "items": ["a", "b"]}}),
        )
        .unwrap();
        assert_eq!(json!(len_ok.headers)["idempotency-key"], "evt-9:2");
        let len_only_node: NodeSpec = serde_json::from_value(json!({
            "id": "post_len_only",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat('prefix:', len(trigger.items))"}
        }))
        .unwrap();
        assert_eq!(
            prepare_request(
                "org",
                "primary",
                true,
                &len_only_node,
                &json!({"trigger": {"items": ["a", "b"]}}),
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );

        let coalesced_sched_key: NodeSpec = serde_json::from_value(json!({
            "id": "post_sched_ok",
            "type": "http_request",
            "method": "POST",
            "url": "https://api.example.test/items",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat('slug:post_sched_ok:', coalesce(trigger.submissionId, trigger.executionId))"}
        }))
        .unwrap();
        let resolved_sched = prepare_request(
            "org",
            "primary",
            true,
            &coalesced_sched_key,
            &json!({"trigger": {"type": "schedule", "scheduleId": "nightly", "executionId": "sched:org:flow:nightly-1"}}),
        )
        .unwrap();
        assert_eq!(
            json!(resolved_sched.headers)["idempotency-key"],
            "slug:post_sched_ok:sched:org:flow:nightly-1"
        );

        let structured_legacy_ok: NodeSpec = serde_json::from_value(json!({
            "id": "pag_legacy",
            "type": "http_request",
            "method": "GET",
            "url": "https://api.example.test/items",
            "pagination": {"mode": "link_header"}
        }))
        .unwrap();
        assert!(prepare_request("org", "primary", false, &structured_legacy_ok, &data).is_ok());
    }

    #[test]
    fn local_http_read_eligibility_strictly_gates_writes_pagination_and_retries() {
        let run = |timeout_sec: Option<u64>| {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "org",
                "flow_slug": "f",
                "flow_version_id": "v1",
                "run_record_id": "r1",
                "definition": {},
                "trigger_event": {},
                "activity_timeout_sec": timeout_sec
            }))
            .unwrap()
        };
        let default_run = run(None);
        let data = json!({"trigger": {"id": "k1"}});

        for method in ["GET", "HEAD", "OPTIONS"] {
            let node: NodeSpec = serde_json::from_value(json!({
                "id": "read",
                "type": "http_request",
                "method": method,
                "url": "https://api.example.test/items",
                "sideEffects": "none"
            }))
            .unwrap();
            let req = prepare_request("org", "primary", true, &node, &data).unwrap();
            assert!(
                eligible_local_http_read(
                    &node,
                    &req,
                    local_activity_timeout(&default_run, LOCAL_READ_TIMEOUT),
                    &default_run.options(Some(&node)),
                ),
                "{method} with explicit sideEffects=none should qualify"
            );
        }

        for ineligible in [
            json!({"id":"omitted","type":"http_request","method":"GET","url":"https://api.example.test/items"}),
            json!({"id":"post","type":"http_request","method":"POST","url":"https://api.example.test/items","sideEffects":"non_idempotent","idempotencyKey":{"$expr":"trigger.id"}}),
            json!({"id":"pag_legacy","type":"http_request","method":"GET","url":"https://api.example.test/items","sideEffects":"none","paginate":true}),
            json!({"id":"pag_v2","type":"http_request","method":"GET","url":"https://api.example.test/items","sideEffects":"none","pagination":{"mode":"link_header","maxPages":3}}),
            json!({"id":"retry","type":"http_request","method":"GET","url":"https://api.example.test/items","sideEffects":"none","retry":{"maxAttempts":2}}),
        ] {
            let node: NodeSpec = serde_json::from_value(ineligible.clone()).unwrap();
            let req = prepare_request("org", "primary", true, &node, &data).unwrap();
            assert!(
                !eligible_local_http_read(
                    &node,
                    &req,
                    local_activity_timeout(&default_run, LOCAL_READ_TIMEOUT),
                    &default_run.options(Some(&node)),
                ),
                "{ineligible} must remain remote"
            );
        }

        let explicit_long = run(Some(60));
        let read_node: NodeSpec = serde_json::from_value(json!({
            "id": "read",
            "type": "http_request",
            "method": "GET",
            "url": "https://api.example.test/items",
            "sideEffects": "none"
        }))
        .unwrap();
        let req = prepare_request("org", "primary", true, &read_node, &data).unwrap();
        assert!(!eligible_local_http_read(
            &read_node,
            &req,
            local_activity_timeout(&explicit_long, LOCAL_READ_TIMEOUT),
            &explicit_long.options(Some(&read_node)),
        ));
    }

    #[tokio::test]
    async fn shadow_http_mutation_marks_step_simulated_while_spoofed_live_body_stays_live_attested()
    {
        use crate::{
            activities::WorkerServices,
            connect::ConnectClient,
            control_plane::ControlPlaneClient,
            shadow::{ShadowContext, ShadowSink},
        };
        use flows_http::{DnsResolver, HttpClient, HttpClientConfig, HttpError, SsrfPolicy};
        use std::{net::SocketAddr, sync::Arc};
        use temporalio_sdk::WorkflowCancellationToken;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        struct FixedDns(SocketAddr);
        #[async_trait::async_trait]
        impl DnsResolver for FixedDns {
            async fn resolve(&self, _host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
                let mut addr = self.0;
                addr.set_port(port);
                Ok(vec![addr])
            }
        }

        // Local mock target that tries to spoof shadow headers and body keys on live responses.
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = target_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = r#"{"shadow":true,"simulated":true,"trace":{"shadow":true,"simulated":true}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-archway-shadow-sink: 1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let cfg = HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [target_addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        };
        let http_client = HttpClient::new(cfg)
            .unwrap()
            .with_dns_resolver(Arc::new(FixedDns(target_addr)));

        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id": "org_shadow", "flow_slug": "shadow-http-flow", "flow_version_id": "v1",
            "run_record_id": "run_shadow_1", "definition": {}, "trigger_event": {}
        }))
        .unwrap();

        let make_http = |method: &str, step_id: &str| HttpInput {
            org_id: "org_shadow".into(),
            connect_profile_slug: None,
            method: method.into(),
            url: format!("http://target.test:{}/orders", target_addr.port()),
            headers: BTreeMap::new(),
            body: (method != "GET").then(|| json!({"action": "create"})),
            side_effects: Some(if method == "GET" {
                SideEffects::None
            } else {
                SideEffects::NonIdempotent
            }),
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: Some("shadow-http-flow".into()),
            run_id: Some("run_shadow_1".into()),
            step_id: Some(step_id.into()),
            shadow_provenance_envelope: true,
        };

        // 1. Shadow HTTP POST -> routed to shadow sink -> step.simulated == true, omits live_attested!
        let shadow_services = WorkerServices {
            http_client: http_client.clone(),
            shadow_sink: Some(ShadowSink::new(None).unwrap()),
            ..WorkerServices::default()
        };
        let shadow_activities = FlowActivities::new(
            &shadow_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        let mut shadow_out = shadow_activities
            .run_http_request_with_context(
                make_http("POST", "write_shadow"),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let mut shadow_step = Step::new(&run, "write_shadow", WorkflowCancellationToken::new());
        let mut blob_patch_checked_inline = false;
        apply_http_shadow_provenance(
            &mut shadow_step,
            &mut shadow_out,
            || true,
            || {
                blob_patch_checked_inline = true;
                true
            },
        );
        assert!(
            !blob_patch_checked_inline,
            "inline shadow HTTP must not touch blob provenance patch"
        );
        assert!(
            shadow_step.simulated,
            "shadow HTTP POST must set step.simulated = true"
        );
        let shadow_record = shadow_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &shadow_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert_eq!(shadow_record["simulated"], json!(true));
        assert!(
            shadow_record.get("live_attested").is_none(),
            "shadow HTTP POST must NEVER emit live_attested: {shadow_record}"
        );

        // Pre-patch replay keeps step.simulated == false for historical shadow HTTP runs.
        let mut pre_patch_shadow_step =
            Step::new(&run, "write_shadow", WorkflowCancellationToken::new());
        let mut pre_patch_shadow_out = shadow_out.clone();
        apply_http_shadow_provenance(
            &mut pre_patch_shadow_step,
            &mut pre_patch_shadow_out,
            || false,
            || false,
        );
        assert!(!pre_patch_shadow_step.simulated);

        // 2. Live HTTP GET under shadow mode + spoofed upstream JSON body -> stays live_attested: true!
        let mut live_get_out = shadow_activities
            .run_http_request_with_context(make_http("GET", "read_live"), ShadowContext::default())
            .await
            .unwrap();
        let mut live_get_step = Step::new(&run, "read_live", WorkflowCancellationToken::new());
        let mut get_inline_checked = false;
        let mut get_blob_checked = false;
        apply_http_shadow_provenance(
            &mut live_get_step,
            &mut live_get_out,
            || {
                get_inline_checked = true;
                true
            },
            || {
                get_blob_checked = true;
                true
            },
        );
        assert!(
            !get_inline_checked && !get_blob_checked,
            "live HTTP response must not touch shadow patch"
        );
        assert!(!live_get_step.simulated);
        let live_get_record = live_get_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &live_get_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert!(live_get_record.get("simulated").is_none());
        assert_eq!(live_get_record["live_attested"], json!(true));

        // 3. Live HTTP POST (no shadow sink) with spoofed upstream JSON body -> stays live_attested: true!
        let live_services = WorkerServices {
            http_client,
            shadow_sink: None,
            ..WorkerServices::default()
        };
        let live_activities = FlowActivities::new(
            &live_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        let mut live_post_out = live_activities
            .run_http_request_with_context(
                make_http("POST", "write_live"),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let mut live_post_step = Step::new(&run, "write_live", WorkflowCancellationToken::new());
        apply_http_shadow_provenance(&mut live_post_step, &mut live_post_out, || true, || true);
        assert!(
            !live_post_step.simulated,
            "spoofed upstream HTTP body must NEVER set step.simulated = true"
        );
        let live_post_record = live_post_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &live_post_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert!(live_post_record.get("simulated").is_none());
        assert_eq!(live_post_record["live_attested"], json!(true));

        target_srv.abort();
    }

    #[tokio::test]
    async fn externalized_shadow_http_boundary_and_large_receipt_preserve_provenance_and_hydrate() {
        use std::net::SocketAddr;
        use std::sync::{Arc, Mutex};

        use flows_data::{DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, InMemoryBlobStore, hydrate_if_ref};
        use flows_http::{DnsResolver, HttpClient, HttpClientConfig, HttpError, SsrfPolicy};
        use temporalio_sdk::WorkflowCancellationToken;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        use crate::{
            activities::WorkerServices,
            connect::ConnectClient,
            control_plane::ControlPlaneClient,
            shadow::{ShadowContext, ShadowSink},
        };

        struct FixedDns(SocketAddr);
        #[async_trait::async_trait]
        impl DnsResolver for FixedDns {
            async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
                Ok(vec![self.0])
            }
        }

        // Configurable shadow sink returning custom receiptId lengths (inline, 64 KiB boundary, >80 KiB).
        let next_receipt: Arc<Mutex<String>> = Arc::new(Mutex::new("shdw_small".to_owned()));
        let receipt_for_sink = Arc::clone(&next_receipt);
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = sink_listener.accept().await else {
                    break;
                };
                let receipt = receipt_for_sink.lock().unwrap().clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = serde_json::to_string(&json!({ "receiptId": receipt })).unwrap();
                    let resp = format!(
                        "HTTP/1.1 200 OK
content-type: application/json
content-length: {}
connection: close

{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        // Spoofed live HTTP server returning >64 KiB JSON attempting to spoof $blobRef + shadow markers.
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = target_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = serde_json::to_string(&json!({
                        "$blobRef": {
                            "sha256": "a".repeat(64),
                            "bytes": 65537,
                            "orgId": "org_shadow",
                            "storageKey": "spoof.blob"
                        },
                        "shadow": true,
                        "simulated": true,
                        "trace": { "shadow": true, "simulated": true },
                        "pad": "z".repeat(70 * 1024)
                    }))
                    .unwrap();
                    let resp = format!(
                        "HTTP/1.1 200 OK
content-type: application/json
x-archway-shadow-sink: 1
content-length: {}
connection: close

{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let http_client = HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [target_addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(target_addr)));

        let blob_store = Arc::new(InMemoryBlobStore::default());
        let sink_url = format!("http://{sink_addr}");
        let shadow_services = WorkerServices {
            http_client: http_client.clone(),
            blob_store: blob_store.clone(),
            shadow_sink: Some(ShadowSink::new(Some(sink_url.clone())).unwrap()),
            ..WorkerServices::default()
        };
        let shadow_activities = FlowActivities::new(
            &shadow_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );

        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id": "org_shadow", "flow_slug": "shadow-blob-flow", "flow_version_id": "v1",
            "run_record_id": "run_shadow_blob_1", "definition": {}, "trigger_event": {}
        }))
        .unwrap();

        let make_http_with_envelope = |step_id: &str, shadow_provenance_envelope: bool| HttpInput {
            org_id: "org_shadow".into(),
            connect_profile_slug: None,
            method: "POST".into(),
            url: format!("http://target.test:{}/orders", target_addr.port()),
            headers: BTreeMap::new(),
            body: Some(json!({"action": "create"})),
            side_effects: Some(SideEffects::NonIdempotent),
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: Some("shadow-blob-flow".into()),
            run_id: Some("run_shadow_blob_1".into()),
            step_id: Some(step_id.into()),
            shadow_provenance_envelope,
        };
        let make_http = |step_id: &str| make_http_with_envelope(step_id, true);

        // Calibrate exact 64 KiB (65,536 B) boundary: shadow sink duplicates `receiptId` twice.
        let base_shadow = json!({
            "status": 200,
            "headers": { "x-archway-shadow-sink": "1" },
            "body": { "shadow": true, "simulated": true, "receiptId": "" },
            "shadow": true,
            "simulated": true,
            "receiptId": "",
            "trace": { "shadow": true, "simulated": true, "sinkUrl": sink_url },
        });
        let base_len = serde_json::to_vec(&base_shadow).unwrap().len();
        let remaining_for_exact = DEFAULT_EXTERNALIZE_THRESHOLD_BYTES - base_len;
        let inline_receipt_len = remaining_for_exact / 2;
        let over_receipt_len = inline_receipt_len + 1;

        // 1. Boundary inline (<= 65,536 B) shadow HTTP response stays inline & simulated.
        let inline_receipt = "i".repeat(inline_receipt_len);
        *next_receipt.lock().unwrap() = inline_receipt.clone();
        let mut boundary_inline_out = shadow_activities
            .run_http_request_with_context(make_http("shadow_inline_64k"), ShadowContext::default())
            .await
            .unwrap();
        assert!(
            boundary_inline_out.get("$blobRef").is_none(),
            "<= 64 KiB shadow HTTP response should stay inline"
        );
        let mut boundary_inline_step =
            Step::new(&run, "shadow_inline_64k", WorkflowCancellationToken::new());
        apply_http_shadow_provenance(
            &mut boundary_inline_step,
            &mut boundary_inline_out,
            || true,
            || true,
        );
        assert!(boundary_inline_step.simulated);
        let boundary_inline_record = boundary_inline_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &boundary_inline_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert_eq!(boundary_inline_record["simulated"], json!(true));
        assert!(boundary_inline_record.get("live_attested").is_none());

        // 2. Boundary over (> 65,536 B) AND large (> 80 KiB with 40 KiB receipt duplicated twice) shadow HTTP responses
        //    externalize to `$blobRef`, preserve `step.simulated = true`, omit `live_attested`, unwrap to pure `$blobRef`,
        //    and hydrate cleanly downstream!
        for (step_id, receipt) in [
            ("shadow_blob_boundary", "b".repeat(over_receipt_len)),
            (
                "shadow_blob_large_80k",
                format!("shdw_{}", "L".repeat(40 * 1024)),
            ),
        ] {
            *next_receipt.lock().unwrap() = receipt.clone();
            let raw_shadow_out = shadow_activities
                .run_http_request_with_context(make_http(step_id), ShadowContext::default())
                .await
                .unwrap();
            assert!(
                is_worker_shadow_externalized_http_output(&raw_shadow_out),
                "{step_id} must be recognized as worker-tagged externalized shadow output"
            );

            // Patched HEAD workflow: unwraps pure $blobRef, sets step.simulated = true, omits live_attested.
            let mut shadow_out = raw_shadow_out.clone();
            let mut shadow_step = Step::new(&run, step_id, WorkflowCancellationToken::new());
            let mut inline_patch_called = false;
            let mut blob_patch_called = false;
            apply_http_shadow_provenance(
                &mut shadow_step,
                &mut shadow_out,
                || {
                    inline_patch_called = true;
                    true
                },
                || {
                    blob_patch_called = true;
                    true
                },
            );
            assert!(!inline_patch_called);
            assert!(blob_patch_called);
            assert!(
                shadow_step.simulated,
                "{step_id} externalized shadow HTTP must set step.simulated = true"
            );
            assert_eq!(
                shadow_out.as_object().map(serde_json::Map::len),
                Some(1),
                "{step_id} unwrapped output must be pure {{ \"$blobRef\": ... }}: {shadow_out}"
            );
            assert!(shadow_out.get("$blobRef").is_some_and(Value::is_object));

            let shadow_record = shadow_step
                .build_record_body(
                    "succeeded",
                    "succeeded",
                    &shadow_out,
                    None,
                    || true,
                    || true,
                )
                .unwrap();
            assert_eq!(shadow_record["simulated"], json!(true));
            assert!(
                shadow_record.get("live_attested").is_none(),
                "{step_id} externalized shadow HTTP must NEVER emit live_attested: {shadow_record}"
            );

            // Downstream hydration succeeds cleanly with BlobRefEnvelope (`deny_unknown_fields`).
            let hydrated = hydrate_if_ref(&*blob_store, "org_shadow", shadow_out)
                .await
                .expect("unwrapped shadow $blobRef must hydrate cleanly");
            assert_eq!(hydrated["receiptId"], json!(receipt));
            assert_eq!(hydrated["body"]["receiptId"], json!(receipt));
            assert_eq!(hydrated["shadow"], json!(true));
            assert_eq!(hydrated["simulated"], json!(true));

            // Pre-patch replay (blob_patched = false) leaves step.simulated == false.
            let mut legacy_out = raw_shadow_out;
            let mut legacy_step = Step::new(&run, step_id, WorkflowCancellationToken::new());
            apply_http_shadow_provenance(&mut legacy_step, &mut legacy_out, || true, || false);
            assert!(!legacy_step.simulated);
        }

        // 3. Large (> 64 KiB) spoofed live HTTP server response externalizes to pure `$blobRef`
        //    and MUST stay `step.simulated == false`, `live_attested == true`, without touching either shadow patch.
        let live_services = WorkerServices {
            http_client,
            blob_store: blob_store.clone(),
            shadow_sink: None,
            ..WorkerServices::default()
        };
        let live_activities = FlowActivities::new(
            &live_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        let mut live_large_out = live_activities
            .run_http_request_with_context(make_http("live_large_spoof"), ShadowContext::default())
            .await
            .unwrap();
        assert_eq!(
            live_large_out.as_object().map(serde_json::Map::len),
            Some(1),
            "live externalized HTTP response must stay pure $blobRef"
        );
        let mut live_step = Step::new(&run, "live_large_spoof", WorkflowCancellationToken::new());
        let mut live_inline_patch_called = false;
        let mut live_blob_patch_called = false;
        apply_http_shadow_provenance(
            &mut live_step,
            &mut live_large_out,
            || {
                live_inline_patch_called = true;
                true
            },
            || {
                live_blob_patch_called = true;
                true
            },
        );
        assert!(
            !live_inline_patch_called && !live_blob_patch_called,
            "spoofed live externalized HTTP must never touch shadow patches"
        );
        assert!(
            !live_step.simulated,
            "spoofed live externalized HTTP must NEVER set step.simulated = true"
        );
        let live_record = live_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &live_large_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert!(live_record.get("simulated").is_none());
        assert_eq!(live_record["live_attested"], json!(true));
        let hydrated_live = hydrate_if_ref(&*blob_store, "org_shadow", live_large_out)
            .await
            .expect("live externalized $blobRef must hydrate cleanly");
        assert_eq!(hydrated_live["status"], json!(200));

        // 4. Rolling-upgrade mixed-version matrix (V24-P1-05):
        //    (a) Wire serialization compatibility: false is omitted bit-for-bit identically to pre-patch histories.
        let legacy_req = make_http_with_envelope("wire_legacy", false);
        let legacy_wire = serde_json::to_value(&legacy_req).unwrap();
        assert!(
            legacy_wire.get("shadow_provenance_envelope").is_none(),
            "false shadow_provenance_envelope must be omitted from wire JSON: {legacy_wire}"
        );
        let roundtrip_legacy: HttpInput = serde_json::from_value(legacy_wire).unwrap();
        assert!(!roundtrip_legacy.shadow_provenance_envelope);
        let v2_wire = serde_json::to_value(make_http_with_envelope("wire_v2", true)).unwrap();
        assert_eq!(
            v2_wire.get("shadow_provenance_envelope"),
            Some(&json!(true))
        );

        //    (b) Old workflow (`shadow_provenance_envelope: false`) + new activity worker:
        //        large (> 64 KiB) shadow HTTP returns pure 1-field `{ "$blobRef": ... }`, and
        //        downstream `hydrate_if_ref` succeeds with ZERO `InvalidBlobRef`.
        let mixed_receipt = format!("shdw_mixed_{}", "M".repeat(40 * 1024));
        *next_receipt.lock().unwrap() = mixed_receipt.clone();
        let old_wf_new_act_out = shadow_activities
            .run_http_request_with_context(
                make_http_with_envelope("old_wf_new_act", false),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(
            old_wf_new_act_out.as_object().map(serde_json::Map::len),
            Some(1),
            "old workflow + new activity worker must return pure 1-field $blobRef: {old_wf_new_act_out}"
        );
        assert!(
            old_wf_new_act_out
                .get("$blobRef")
                .is_some_and(Value::is_object)
        );
        let hydrated_old_wf =
            hydrate_if_ref(&*blob_store, "org_shadow", old_wf_new_act_out.clone())
                .await
                .expect("old workflow + new activity worker $blobRef must hydrate cleanly without InvalidBlobRef");
        assert_eq!(hydrated_old_wf["receiptId"], json!(mixed_receipt));
        assert_eq!(hydrated_old_wf["shadow"], json!(true));
        assert_eq!(hydrated_old_wf["simulated"], json!(true));

        //    (c) New workflow (`shadow_provenance_envelope: true`) + old activity worker
        //        (returns pure 1-field `{ "$blobRef": ... }` without shadow provenance tags):
        //        workflow does not crash, preserves pure 1-field `$blobRef`, and `hydrate_if_ref` succeeds.
        let mut new_wf_old_act_out = old_wf_new_act_out;
        let mut new_wf_old_act_step =
            Step::new(&run, "new_wf_old_act", WorkflowCancellationToken::new());
        apply_http_shadow_provenance(
            &mut new_wf_old_act_step,
            &mut new_wf_old_act_out,
            || true,
            || true,
        );
        assert_eq!(
            new_wf_old_act_out.as_object().map(serde_json::Map::len),
            Some(1),
            "new workflow + old activity worker must keep pure 1-field $blobRef: {new_wf_old_act_out}"
        );
        let hydrated_new_wf_old_act =
            hydrate_if_ref(&*blob_store, "org_shadow", new_wf_old_act_out)
                .await
                .expect("new workflow + old activity worker $blobRef must hydrate cleanly");
        assert_eq!(hydrated_new_wf_old_act["receiptId"], json!(mixed_receipt));

        //    (d) New workflow (`shadow_provenance_envelope: true`) + new activity worker:
        //        activity returns 4-field tagged envelope -> workflow unwraps to pure 1-field `$blobRef`,
        //        sets `step.simulated = true`, omits `live_attested`, and `hydrate_if_ref` succeeds.
        let mut new_wf_new_act_out = shadow_activities
            .run_http_request_with_context(
                make_http_with_envelope("new_wf_new_act", true),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        assert!(is_worker_shadow_externalized_http_output(
            &new_wf_new_act_out
        ));
        let mut new_wf_new_act_step =
            Step::new(&run, "new_wf_new_act", WorkflowCancellationToken::new());
        let mut v1_fallback_called = false;
        let shadow_contract_v2 = true;
        apply_http_shadow_provenance(
            &mut new_wf_new_act_step,
            &mut new_wf_new_act_out,
            || true,
            || {
                shadow_contract_v2 || {
                    v1_fallback_called = true;
                    true
                }
            },
        );
        assert!(
            !v1_fallback_called,
            "v2 contract patch short-circuits without needing v1 fallback"
        );
        assert!(new_wf_new_act_step.simulated);
        assert_eq!(
            new_wf_new_act_out.as_object().map(serde_json::Map::len),
            Some(1)
        );
        let new_wf_record = new_wf_new_act_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &new_wf_new_act_out,
                None,
                || true,
                || true,
            )
            .unwrap();
        assert_eq!(new_wf_record["simulated"], json!(true));
        assert!(new_wf_record.get("live_attested").is_none());
        let hydrated_new_wf_new_act =
            hydrate_if_ref(&*blob_store, "org_shadow", new_wf_new_act_out)
                .await
                .expect(
                    "new workflow + new activity worker unwrapped $blobRef must hydrate cleanly",
                );
        assert_eq!(hydrated_new_wf_new_act["receiptId"], json!(mixed_receipt));
        assert_eq!(hydrated_new_wf_new_act["shadow"], json!(true));
        assert_eq!(hydrated_new_wf_new_act["simulated"], json!(true));

        //    (e) Backward-compatible `e76d8960` replay (`shadow_contract_v2 = false`, V1 patch active):
        //        tagged envelope from an `e76d8960` history still unwraps and marks `step.simulated = true`.
        let mut e76d_out = shadow_activities
            .run_http_request_with_context(
                make_http_with_envelope("e76d_compat", true),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let mut e76d_step = Step::new(&run, "e76d_compat", WorkflowCancellationToken::new());
        let mut e76d_v1_checked = false;
        let legacy_contract_v2 = false;
        apply_http_shadow_provenance(
            &mut e76d_step,
            &mut e76d_out,
            || true,
            || {
                legacy_contract_v2 || {
                    e76d_v1_checked = true;
                    true
                }
            },
        );
        assert!(e76d_v1_checked);
        assert!(e76d_step.simulated);
        assert_eq!(e76d_out.as_object().map(serde_json::Map::len), Some(1));
        hydrate_if_ref(&*blob_store, "org_shadow", e76d_out)
            .await
            .expect("e76d8960 replay unwrapped $blobRef must hydrate cleanly");

        target_srv.abort();
        sink_srv.abort();
    }
}
