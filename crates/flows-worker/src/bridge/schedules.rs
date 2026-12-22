use std::{collections::BTreeMap, time::Duration};

use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
};
use serde::Deserialize;
use serde_json::{Value, json};
use temporalio_client::{
    schedules::{
        CreateScheduleOptions, ScheduleAction, ScheduleError, ScheduleOverlapPolicy, ScheduleSpec,
    },
    tonic::Code,
};

use super::{Bridge, Response, signal_org};
use crate::{
    activities::PollTickInput,
    workflow::{FlowPollTick, FlowRun, FlowRunInput},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScheduleRequest {
    org_id: String,
    schedule_id: String,
    flow_id: String,
    flow_slug: String,
    flow_version_id: String,
    definition: Value,
    #[serde(default)]
    cron: Option<String>,
    #[serde(default)]
    interval_sec: Option<u64>,
    timezone: Option<String>,
    overlap_policy: Option<String>,
    paused: Option<bool>,
    #[serde(default)]
    subflows: BTreeMap<String, Value>,
}

fn status(error: ScheduleError) -> StatusCode {
    match error {
        ScheduleError::Rpc(s) if s.code() == Code::InvalidArgument => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    }
}

pub(super) async fn sync(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: ScheduleRequest = bridge.decode(uri.path(), &headers, &body)?;
    let org_id = signal_org(&headers, Some(req.org_id))?;
    let cron_valid = req
        .cron
        .as_deref()
        .is_some_and(flows_kernel::validate::valid_cron);
    let interval_valid = req
        .interval_sec
        .is_some_and(|secs| (30..=86_400).contains(&secs));
    let has_valid_cadence = (req.cron.is_some() ^ req.interval_sec.is_some())
        && (if req.cron.is_some() {
            cron_valid
        } else {
            interval_valid
        });
    let is_poll = req.definition["trigger"]["type"].as_str() == Some("poll");
    let schedule_kind_matches = req.schedule_id.starts_with("poll.") == is_poll;
    if org_id.contains(':')
        || req.schedule_id.contains(':')
        || req.flow_id.contains(':')
        || !schedule_kind_matches
        || [
            &req.schedule_id,
            &req.flow_id,
            &req.flow_slug,
            &req.flow_version_id,
        ]
        .iter()
        .any(|s| s.trim().is_empty())
        || !has_valid_cadence
        || !req.definition.is_object()
        || req.definition["slug"] != req.flow_slug
        || req
            .subflows
            .values()
            .any(|v| flows_kernel::validate::secrets::inspect(v).is_err())
        || !flows_kernel::validate_flow_value(&req.definition).valid
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let overlap = match req.overlap_policy.as_deref() {
        None | Some("skip") => ScheduleOverlapPolicy::Skip,
        Some("buffer" | "buffer_all") => ScheduleOverlapPolicy::BufferAll,
        Some("cancel" | "cancel_other") => ScheduleOverlapPolicy::CancelOther,
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let schedule_id = format!("{org_id}:{}", req.schedule_id);
    let action = if is_poll {
        let Some(connect_profile_slug) = req.definition["tenant"]["connectProfileSlug"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
        else {
            return Err(StatusCode::BAD_REQUEST);
        };
        let workflow_id = format!("poll:{org_id}:{}:{}", req.flow_id, req.schedule_id);
        let poll_input = PollTickInput {
            org_id,
            flow_id: req.flow_id,
            flow_slug: req.flow_slug,
            flow_version_id: req.flow_version_id,
            connect_profile_slug,
            trigger: req.definition["trigger"].clone(),
        };
        ScheduleAction::start_workflow(
            FlowPollTick::run,
            poll_input,
            &bridge.task_queue,
            workflow_id,
        )
    } else {
        let workflow_id = format!("sched:{org_id}:{}:{}", req.flow_id, req.schedule_id);
        let input = FlowRunInput {
            org_runner_queues: bridge.runner_queues(&org_id),
            org_id,
            flow_slug: req.flow_slug,
            flow_version_id: req.flow_version_id,
            definition: req.definition,
            trigger_event: json!({"type":"schedule","scheduleId":req.schedule_id,"flowId":req.flow_id}),
            subflows: req.subflows,
            poll_interval_sec: bridge.poll_interval_sec,
            activity_timeout_sec: bridge.activity_timeout_sec,
            agent_task_queue: bridge.agent_task_queue.clone(),
            person_key: None,
            replay: None,
            run_record_id: workflow_id.clone(),
            record_steps: Some(true),
            register_run: Some(true),
            cancel_on_withdrawal: None,
            inline_js_code: None,
            strict_trigger_validation: Some(true),
        };
        ScheduleAction::start_workflow(FlowRun::run, input, &bridge.task_queue, workflow_id)
    };
    let spec = if let Some(cron) = req.cron {
        ScheduleSpec::builder()
            .cron_strings(vec![cron])
            .timezone_name(req.timezone.unwrap_or_default())
            .build()
    } else {
        let secs = req.interval_sec.ok_or(StatusCode::BAD_REQUEST)?;
        ScheduleSpec::builder()
            .intervals(vec![Duration::from_secs(secs).into()])
            .timezone_name(req.timezone.unwrap_or_default())
            .build()
    };
    let paused = req.paused.unwrap_or_default();
    let options = CreateScheduleOptions::builder()
        .action(action.clone())
        .spec(spec.clone())
        .overlap_policy(overlap)
        .paused(paused)
        .build();
    let created = match bridge.client.create_schedule(&schedule_id, options).await {
        Ok(_) => true,
        Err(ScheduleError::Rpc(s)) if s.code() == Code::AlreadyExists => {
            bridge
                .client
                .get_schedule_handle(&schedule_id)
                .update(
                    move |update| {
                        update
                            .set_action(action)
                            .set_spec(spec)
                            .set_overlap_policy(overlap)
                            .set_paused(paused);
                    },
                    Default::default(),
                )
                .await
                .map_err(status)?;
            false
        }
        Err(err) => return Err(status(err)),
    };
    Ok(Json(
        json!({"ok":true, "scheduleId":schedule_id, "created":created, "updated":!created, "paused":paused}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRequest {
    org_id: Option<String>,
}

fn owned_schedule(org_id: &str, id: &str) -> Result<String, StatusCode> {
    if org_id.contains(':') || id.trim().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    match id.split_once(':') {
        Some((owner, _)) if owner != org_id => Err(StatusCode::FORBIDDEN),
        Some((_, suffix)) if suffix.trim().is_empty() => Err(StatusCode::BAD_REQUEST),
        Some(_) => Ok(id.to_owned()),
        None => Ok(format!("{org_id}:{id}")),
    }
}

pub(super) async fn delete(
    State(bridge): State<Bridge>,
    path: Option<Path<String>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    bridge.verify("DELETE", uri.path(), &headers, &body)?;
    let body_org = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<DeleteRequest>(&body)
            .map_err(|_| StatusCode::BAD_REQUEST)?
            .org_id
    };
    let org_id = signal_org(&headers, body_org)?;
    // The literal routes for "sync" and the empty suffix take precedence in Axum.
    let id = path
        .as_deref()
        .map(String::as_str)
        .unwrap_or_else(|| uri.path().trim_start_matches("/schedules/"));
    let schedule_id = owned_schedule(&org_id, id)?;
    let handle = bridge.client.get_schedule_handle(&schedule_id);
    match handle.delete(Default::default()).await {
        Ok(()) => Ok(Json(
            json!({"ok":true, "scheduleId":schedule_id, "deleted":true}),
        )),
        Err(ScheduleError::Rpc(s)) if s.code() == Code::NotFound => Ok(Json(json!({
            "ok":true, "scheduleId":schedule_id, "deleted":false, "notFound":true
        }))),
        Err(err) => Err(status(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delete_scopes_bare_ids_and_checks_the_full_org_prefix() {
        for id in ["daily", "shop:daily"] {
            assert_eq!(owned_schedule("shop", id).unwrap(), "shop:daily");
        }
        for id in ["", "  ", "shop:", "shop: "] {
            assert_eq!(owned_schedule("shop", id), Err(StatusCode::BAD_REQUEST));
        }
        for id in ["shop2:daily", "other:shop:daily"] {
            assert_eq!(owned_schedule("shop", id), Err(StatusCode::FORBIDDEN));
        }
    }
}
