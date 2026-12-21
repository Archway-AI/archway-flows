use flows_worker::{
    control_plane::{sign_internal_request, unix_secs_now},
    workflow::FlowRunInput,
};
use reqwest::StatusCode;
use serde_json::{Value, json};
use temporalio_client::{
    schedules::{ScheduleDescriptionAction, ScheduleError},
    tonic::Code,
};
use temporalio_common::protos::temporal::api::enums::v1::ScheduleOverlapPolicy;

use super::{Harness, ORG, TestResult, flow, harness::BRIDGE};

fn delete(h: &Harness, id: &str, method: &str, body: &str) -> reqwest::RequestBuilder {
    let path = format!("/schedules/{id}");
    let signature = sign_internal_request(BRIDGE, method, &path, body.as_bytes(), unix_secs_now());
    reqwest::Client::new()
        .delete(format!("http://{}{path}", h.worker.addr))
        .timeout(super::DEADLINE)
        .header("x-archway-internal-signature", signature)
        .header("x-archway-org-id", ORG)
        .body(body.to_owned())
}

pub(super) async fn sync_and_delete(h: &Harness) -> TestResult<()> {
    let path = "/schedules/sync";
    let id = format!("{ORG}:annual");
    let handle = h.worker.client.get_schedule_handle(&id);
    let mut request = json!({
        "orgId":ORG,"scheduleId":"annual","flowId":"orders","flowSlug":"wave-test",
        "definition":flow(json!([{"id":"done","type":"noop"}])),
        "flowVersionId":"v1","timezone":"America/Chicago","cron":"0 3 1 1 *","paused":true
    });
    for (key, value) in [
        ("scheduleId", json!("store:annual")),
        ("flowId", json!("orders:store")),
        ("overlapPolicy", json!("unknown")),
        ("definition", json!({})),
        ("cron", json!(" ")),
    ] {
        let mut invalid = request.clone();
        invalid[key] = value;
        assert_eq!(
            h.signed(path, invalid).send().await?.status(),
            StatusCode::BAD_REQUEST
        );
    }
    for (created, version, minute, hour, overlap) in [
        (true, "v1", 0, 3, ScheduleOverlapPolicy::Skip),
        (false, "v2", 15, 14, ScheduleOverlapPolicy::BufferAll),
    ] {
        if !created {
            request["flowVersionId"] = json!(version);
            request["cron"] = json!("15 14 1 1 *");
            request["overlapPolicy"] = json!("buffer");
            request["paused"] = json!(false);
        }
        let response = h.signed(path, request.clone()).send().await?;
        assert_eq!(response.status(), StatusCode::OK);
        let result: Value = response.json().await?;
        assert_eq!(
            result,
            json!({
                "ok":true,"scheduleId":id,"created":created,"updated":!created,"paused":created
            })
        );
        let description = handle.describe(Default::default()).await?;
        assert_eq!(description.paused(), created);
        let schedule = description.raw().schedule.as_ref().unwrap();
        let spec = schedule.spec.as_ref().unwrap();
        assert_eq!(spec.timezone_name, "America/Chicago");
        // Temporal canonicalizes a cron expression to a structured calendar.
        assert_eq!(spec.structured_calendar.len(), 1);
        let calendar = &spec.structured_calendar[0];
        assert_eq!(calendar.minute[0].start, minute);
        assert_eq!(calendar.hour[0].start, hour);
        assert_eq!(calendar.day_of_month[0].start, 1);
        assert_eq!(calendar.month[0].start, 1);
        assert_eq!(
            schedule.policies.as_ref().unwrap().overlap_policy(),
            overlap
        );
        let ScheduleDescriptionAction::StartWorkflow(action) = description.action() else {
            panic!("expected a workflow action");
        };
        assert_eq!(action.workflow_id(), format!("sched:{ORG}:orders:annual"));
        assert_eq!(action.workflow_type(), "FlowRun");
        let input = action.args::<FlowRunInput>().await?.unwrap();
        assert_eq!(input.org_id, ORG);
        assert_eq!(input.flow_version_id, version);
        assert_eq!(input.definition, request["definition"]);
        assert_eq!(input.record_steps, Some(true));
        assert_eq!(input.register_run, Some(true));
    }

    assert_eq!(
        delete(h, &id, "POST", "").send().await?.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        delete(h, "other:annual", "DELETE", "")
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        delete(h, &id, "DELETE", r#"{"orgId":"other"}"#)
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    let result: Value = delete(h, &id, "DELETE", "")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(result, json!({"ok":true,"scheduleId":id,"deleted":true}));
    assert!(matches!(handle.describe(Default::default()).await,
        Err(ScheduleError::Rpc(s)) if s.code() == Code::NotFound));
    let response = delete(h, &id, "DELETE", "").send().await?;
    assert_eq!(response.status(), StatusCode::OK);
    let result: Value = response.json().await?;
    assert_eq!(
        result,
        json!({"ok":true,"scheduleId":id,"deleted":false,"notFound":true})
    );
    Ok(())
}
