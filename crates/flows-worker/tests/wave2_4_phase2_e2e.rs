#[allow(dead_code)]
#[path = "support/connect.rs"]
mod connect;
#[allow(dead_code)]
#[path = "support/ledger.rs"]
mod ledger;
#[path = "support/ledger_review.rs"]
mod ledger_review;

use std::{
    process::{Child, Command},
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use connect::{Connect, InFlight};
use flows_data::{BlobStore, hydrate_if_ref};
use flows_runner_archd::{
    AllowedBinary, BinaryAllowlist, IsolationPolicy, JournalState, NoopCredentialProvider,
    RunJournal, RunnerConfig, RunnerQueueConfig, cli_payload_sha256,
};
use flows_sandbox::{ArithmeticOp, TransformSpec, compile_transform_to_wasm};
use flows_worker::{
    activities::HttpAgentExecutor,
    bridge::{
        CliRunnerWorkerConfig, WorkerConfig, WorkerHandle, WorkerServices, start_cli_runner_worker,
        start_worker_and_bridge,
    },
    connect::{ConnectEndpoint, ConnectEndpointResolver},
    control_plane::{sign_internal_request, unix_secs_now, verify_internal_signature},
    ledger::{ActionLedgerClient, verify_receipt_chain},
    limits::{ConnectorRateLimiter, TenantConcurrencyLimiter},
    workflow::FlowRun,
};
use futures::future::try_join_all;
use ledger::Ledger;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use temporalio_client::{Connection, ConnectionOptions, Url, errors::WorkflowGetResultError};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use temporalio_sdk::workflow_replayer::{ReplayHistory, WorkflowReplayer, WorkflowReplayerOptions};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Records = Arc<Mutex<Vec<Value>>>;

const ORG: &str = "org-demo";
const NOISY: &str = "org_noisy";
const QUIET: &str = "org_quiet";
const PROFILE: &str = "store-primary";
const QUEUE: &str = "flows-runner-org-demo";
const READ: &str = "shopify_getOrder";
const WRITE: &str = "gorgias_addInternalNote";
const INTERNAL: &str = "loopback-internal";
const BRIDGE: &str = "loopback-bridge";
const LEDGER: &str = "loopback-ledger";
const AGENT_PATH: &str = "/activities/agent.run";
const DEADLINE: Duration = Duration::from_secs(30);

struct Temporal(Child);
impl Drop for Temporal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Temporal {
    async fn start() -> Result<(Self, String)> {
        flows_worker::init_crypto_provider();
        let addr = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
        let mut server = Self(
            Command::new("temporal")
                .args([
                    "server",
                    "start-dev",
                    "--headless",
                    "--ip",
                    "127.0.0.1",
                    "--port",
                    &addr.port().to_string(),
                ])
                .spawn()?,
        );
        let url = Url::parse(&format!("http://{addr}"))?;
        timeout(DEADLINE, async {
            loop {
                if let Some(status) = server.0.try_wait()? {
                    return Err(format!("Temporal exited during startup {status}").into());
                }
                if Connection::connect(ConnectionOptions::new(url.clone()).build())
                    .await
                    .is_ok()
                {
                    return Result::Ok(());
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await??;
        Ok((server, addr.to_string()))
    }
}

fn signed_json(headers: &HeaderMap, path: &str, bytes: &[u8]) -> Value {
    let signature = headers["x-archway-internal-signature"].to_str().unwrap();
    assert!(verify_internal_signature(
        INTERNAL,
        "POST",
        path,
        bytes,
        signature,
        unix_secs_now()
    ));
    let value: Value = serde_json::from_slice(bytes).unwrap();
    let org = value
        .get("orgId")
        .unwrap_or(&value["org_id"])
        .as_str()
        .unwrap();
    assert_eq!(headers["x-archway-org-id"], org);
    value
}

fn schema() -> Value {
    json!({"type":"object","required":["summary","note","orderId"],"properties":{
        "summary":{"type":"string"},"note":{"type":"string"},"orderId":{"type":"string"}
    }})
}

async fn agent(headers: HeaderMap, body: Bytes) -> Json<Value> {
    let req = signed_json(&headers, AGENT_PATH, &body);
    assert_eq!(headers["content-type"], "application/json");
    let request_id = headers["x-archway-request-id"].to_str().unwrap();
    assert_eq!(
        uuid::Uuid::parse_str(request_id).unwrap().get_version_num(),
        4
    );
    assert_eq!(req["orgId"], ORG);
    assert_eq!(req["connectProfileSlug"], PROFILE);
    assert_eq!(req["workflowId"], "agent-draft");
    assert_eq!(req["nodeId"], "draft_agent");
    assert_eq!(req["allowedTools"], json!([READ]));
    assert_eq!(req["outputSchema"], schema());
    assert_eq!(req["input"]["orderId"], "order-42");
    assert!(req.get("warrant").is_none());
    Json(
        json!({"ok":true, "output":{"summary":"Review ready","note":"Approved draft","orderId":req["input"]["orderId"]},
        "usage":{"steps":1,"inputTokens":42,"outputTokens":18,"durationMs":5},
        "toolAudit":[], "traceId":"0123456789abcdef0123456789abcdef"}),
    )
}

async fn record(
    State(records): State<Records>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let value = signed_json(&headers, uri.path(), &body);
    assert!(!value.to_string().contains("war_v1."));
    records.lock().unwrap().push(value);
    StatusCode::OK
}

fn flow(nodes: Vec<Value>) -> Value {
    let mut from = json!("start");
    let mut port = "out";
    let mut edges = Vec::new();
    for node in &nodes {
        edges.push(json!({"from":from,"port":port,"to":node["id"]}));
        from = node["id"].clone();
        port = if node["type"] == "approval" {
            "approved"
        } else if node["onError"]["strategy"] == "route" {
            "error"
        } else {
            "out"
        };
    }
    json!({
        "schema":"archway.flows.definition.v1", "slug":"phase-two","title":"Phase two",
        "tenant":{"connectProfileSlug":PROFILE}, "trigger":{"type":"manual","id":"start"},
        "nodes":nodes,"edges":edges
    })
}

fn validate(definition: &Value) {
    let report = flows_kernel::validate_flow_value(definition);
    assert!(report.valid, "{report:?}");
    flows_kernel::validate::secrets::inspect(definition).unwrap();
}

struct Suite {
    worker: WorkerHandle,
    http: reqwest::Client,
    records: Records,
    ledger: Ledger,
    client: ActionLedgerClient,
    replay: WorkflowReplayer,
}

impl Suite {
    async fn start(&self, org: &str, id: &str, definition: Value, event: Value) -> Result<()> {
        validate(&definition);
        self.post(
            org,
            "/workflows/start",
            json!({
                "workflowId":id,"orgId":org,"flowSlug":definition["slug"],"flowVersionId":"v1",
                "runRecordId":id,"definition":definition,"event":event
            }),
        )
        .await
    }

    async fn post(&self, org: &str, path: &str, value: Value) -> Result<()> {
        let bytes = serde_json::to_vec(&value)?;
        let signature = sign_internal_request(BRIDGE, "POST", path, &bytes, unix_secs_now());
        self.http
            .post(format!("http://{}{path}", self.worker.addr))
            .header("x-archway-org-id", org)
            .header("x-archway-internal-signature", signature)
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    async fn result(&self, id: &str) -> Result<std::result::Result<Value, String>> {
        let handle = self.worker.client.get_workflow_handle::<FlowRun>(id);
        match timeout(DEADLINE, handle.get_result(Default::default())).await? {
            Ok(mut result) => {
                assert_eq!(result["status"], "succeeded", "{id}");
                Ok(Ok(result["output"].take()))
            }
            Err(WorkflowGetResultError::Failed(err)) => Ok(Err(err.failure().message.clone())),
            Err(err) => Err(err.into()),
        }
    }

    async fn replay(&self, id: &str) -> Result<ReplayHistory> {
        let handle = self.worker.client.get_workflow_handle::<FlowRun>(id);
        let replay = self
            .replay
            .replay_workflows([handle.fetch_history(Default::default())])
            .await?
            .pop()
            .unwrap();
        assert!(
            replay.replay_failure.is_none(),
            "{id} failed replay: {:?}",
            replay.replay_failure
        );
        Ok(replay.history)
    }

    async fn success(&self, id: &str) -> Result<Value> {
        let result = self
            .result(id)
            .await?
            .unwrap_or_else(|code| panic!("{id} failed with {code}"));
        self.replay(id).await?;
        Ok(result)
    }

    async fn failed(&self, id: &str, code: &str) -> Result<ReplayHistory> {
        assert_eq!(self.result(id).await?, Err(code.to_owned()), "{id}");
        let terminal = self
            .records
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|r| r["run_id"] == id)
            .unwrap()
            .clone();
        assert_eq!(terminal["error_summary"], code);
        self.replay(id).await
    }

    async fn approve(&self, id: &str) -> Result<(String, Instant)> {
        let key = format!("{id}:review");
        let action = timeout(DEADLINE, async {
            loop {
                if let Some(action) = self.ledger.proposed_action(&key) {
                    break action;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        assert_eq!(
            self.client.get_action(&action).await?.action.status,
            "pending_approval"
        );
        let start = Instant::now();
        self.post(
            ORG,
            &format!("/workflows/{id}/signal/decision"),
            self.ledger.approve(&action),
        )
        .await?;
        Ok((action, start))
    }
}

fn code_nodes() -> Vec<(&'static str, Value, Value, Value)> {
    let spec = TransformSpec::IntArithmetic {
        op: ArithmeticOp::Add,
        operand: 7,
    };
    let wasm = compile_transform_to_wasm(TransformSpec::Wrap { key: "raw".into() }).unwrap();
    vec![
        (
            "code-add",
            json!({"id":"add","type":"code","transformSpec":spec,"input":{"$expr":"trigger.value"}}),
            json!({"value":35}),
            json!(42),
        ),
        (
            "code-raw",
            json!({"id":"raw","type":"code","wasmBase64":STANDARD.encode(wasm),"input":{"$expr":"trigger"}}),
            json!({"ok":true}),
            json!({"raw":{"ok":true}}),
        ),
        (
            "code-inline-js",
            json!({
                "id":"inline_js",
                "type":"code",
                "language":"javascript",
                "code":"return { doubled: input.value * 2 };",
                "input":{"$expr":"trigger"}
            }),
            json!({"value":21}),
            json!({"doubled":42}),
        ),
        (
            "code-inline-ts",
            json!({
                "id":"inline_ts",
                "type":"code",
                "language":"typescript",
                "code":"interface Order { total: number; items: number[] } export default function run(input: Order): { sum: number; vip: boolean } { const sum = input.items.reduce((a, b) => a + b, 0); return { sum, vip: input.total >= 100 }; }",
                "input":{"$expr":"trigger"}
            }),
            json!({"total":150,"items":[20,30,100]}),
            json!({"sum":150,"vip":true}),
        ),
    ]
}

fn spin(route: bool) -> Value {
    let wasm = wat::parse_str(
        r#"(module (memory (export "memory") 1)
        (func (export "alloc") (param i32) (result i32) i32.const 0)
        (func (export "run") (param i32 i32) (result i64) (loop (br 0)) unreachable))"#,
    )
    .unwrap();
    let mut node = json!({"id":"loop_code","type":"code","wasmBase64":STANDARD.encode(wasm),"limits":{"maxFuel":16384}});
    if route {
        node["onError"] = json!({"strategy":"route"});
        flow(vec![
            node,
            json!({"id":"caught","type":"transform","output":{"$expr":"steps.loop_code.error.code"}}),
        ])
    } else {
        flow(vec![node])
    }
}

async fn code(s: &Suite, blobs: &dyn BlobStore, base_config: &WorkerConfig) -> Result<()> {
    for (id, node, event, expected) in code_nodes() {
        s.start(ORG, id, flow(vec![node]), event).await?;
        assert_eq!(s.success(id).await?, expected);
    }
    s.start(ORG, "spin", spin(false), json!({})).await?;
    s.failed("spin", "SANDBOX_OUT_OF_FUEL").await?;
    s.start(ORG, "routed", spin(true), json!({})).await?;
    assert_eq!(s.success("routed").await?, "SANDBOX_OUT_OF_FUEL");

    let js_ergonomics = flow(vec![json!({
        "id": "erg",
        "type": "code",
        "language": "javascript",
        "code": "console.log('sku', input.sku); return { sku: input.sku, dropped: undefined, at: new Date(0), b64: btoa('ok'), q: new URLSearchParams('a=1&b=2').get('b') };",
        "input": {"$expr": "trigger"}
    })]);
    s.start(ORG, "js-erg", js_ergonomics, json!({"sku": "ABC"}))
        .await?;
    assert_eq!(
        s.success("js-erg").await?,
        json!({"sku": "ABC", "at": "1970-01-01T00:00:00.000Z", "b64": "b2s=", "q": "2"})
    );

    let js_throw = flow(vec![json!({
        "id": "boom",
        "type": "code",
        "language": "javascript",
        "code": "const k = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('-'); throw new TypeError('missing sku ' + k);",
        "input": {}
    })]);
    s.start(ORG, "js-throw", js_throw, json!({})).await?;
    let throw_handle = s.worker.client.get_workflow_handle::<FlowRun>("js-throw");
    let throw_err = timeout(DEADLINE, throw_handle.get_result(Default::default())).await?;
    assert!(throw_err.is_err());
    let throw_rec = s
        .records
        .lock()
        .unwrap()
        .iter()
        .rfind(|r| r["run_id"] == "js-throw")
        .unwrap()
        .clone();
    let throw_summary = throw_rec["error_summary"].as_str().unwrap();
    assert!(
        throw_summary.starts_with("SANDBOX_TRAP: TypeError: missing sku"),
        "{throw_summary}"
    );
    assert!(!throw_summary.contains("sk-proj-"), "{throw_summary}");

    let stop_msg_flow = flow(vec![json!({
        "id": "halt",
        "type": "stop_and_error",
        "message": "Order rejected by rule"
    })]);
    s.start(ORG, "stop-msg", stop_msg_flow, json!({})).await?;
    s.failed("stop-msg", "STOP_AND_ERROR: Order rejected by rule")
        .await?;

    let large = json!({"data":"a".repeat(70_000)});
    let identity = json!({"id":"large","type":"code","transformSpec":TransformSpec::Identity,"input":{"$expr":"trigger"}});
    s.start(ORG, "large", flow(vec![identity]), large.clone())
        .await?;
    let reference = s.success("large").await?;
    assert!(reference.get("$blobRef").is_some());
    assert_eq!(hydrate_if_ref(blobs, ORG, reference).await?, large);

    // Live Temporal workflow cancellation reaches sandbox.run via throttled 250ms heartbeats
    // on a sole-permit worker (max_per_org = 1), proving the original activity actually
    // started, held the sole tenant permit, killed & reaped its child before the 5s JS
    // timeout, and released the sole tenant permit promptly.
    let sole_limiter = TenantConcurrencyLimiter::new(1, 1);
    let mut cancel_cfg = base_config.clone();
    cancel_cfg.task_queue = "flows-cancel-test".into();
    // Prove a worker configured without Action Ledger boots and runs non-warranted flows live.
    cancel_cfg.ledger_url = String::new();
    cancel_cfg.ledger_token = String::new();
    cancel_cfg.services.tenant_limiter = sole_limiter.clone();
    cancel_cfg.services.tenant_acquire_timeout = Duration::from_millis(100);
    let cancel_worker = start_worker_and_bridge(cancel_cfg).await?;

    let cancel_flow = flow(vec![json!({
        "id": "hang_js",
        "type": "code",
        "language": "javascript",
        "code": "for (;;) { new Promise(() => { for (;;) {} }); }",
        "limits": {"maxFuel": 5_000_000, "timeoutMs": 5_000}
    })]);
    let start_body = serde_json::to_vec(&json!({
        "workflowId": "code-cancel-js",
        "orgId": ORG,
        "flowSlug": cancel_flow["slug"],
        "flowVersionId": "v1",
        "runRecordId": "code-cancel-js",
        "definition": cancel_flow,
        "event": {}
    }))?;
    let sig = sign_internal_request(
        BRIDGE,
        "POST",
        "/workflows/start",
        &start_body,
        unix_secs_now(),
    );
    s.http
        .post(format!("http://{}/workflows/start", cancel_worker.addr))
        .header("x-archway-org-id", ORG)
        .header("x-archway-internal-signature", sig)
        .header("content-type", "application/json")
        .body(start_body)
        .send()
        .await?
        .error_for_status()?;

    // Confirm the original sandbox.run activity has started and holds the sole tenant permit.
    timeout(Duration::from_secs(5), async {
        loop {
            if sole_limiter
                .try_acquire_or_wait(ORG, Duration::ZERO)
                .await
                .is_err()
            {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;

    let cancel_started = Instant::now();
    let handle = cancel_worker
        .client
        .get_workflow_handle::<FlowRun>("code-cancel-js");
    handle.cancel(Default::default()).await?;

    // Wait for the sole tenant permit to be freed AFTER child kill & reap, well before 5s timeout.
    let reacquired = timeout(Duration::from_millis(2_500), async {
        loop {
            if let Ok(permit) = sole_limiter.try_acquire_or_wait(ORG, Duration::ZERO).await {
                break permit;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .map_err(|_| {
        format!(
            "sole tenant permit was not released within 2.5s after cancel ({:?})",
            cancel_started.elapsed()
        )
    })?;
    assert!(
        cancel_started.elapsed() < Duration::from_millis(2_500),
        "cancellation permit recovery took {:?}",
        cancel_started.elapsed()
    );
    drop(reacquired);

    let cancelled_outcome = timeout(DEADLINE, handle.get_result(Default::default())).await?;
    assert!(
        matches!(
            cancelled_outcome,
            Err(WorkflowGetResultError::Cancelled { .. })
        ),
        "expected Cancelled workflow outcome, got {cancelled_outcome:?}"
    );

    // Run a follow-up inline JS flow on the same sole-permit worker to confirm clean recovery.
    let recovery_flow = flow(vec![json!({
        "id": "after",
        "type": "code",
        "language": "javascript",
        "code": "return { recovered: input.n + 1 };",
        "input": {"$expr": "trigger"}
    })]);
    let rec_body = serde_json::to_vec(&json!({
        "workflowId": "code-after-cancel",
        "orgId": ORG,
        "flowSlug": recovery_flow["slug"],
        "flowVersionId": "v1",
        "runRecordId": "code-after-cancel",
        "definition": recovery_flow,
        "event": {"n": 41}
    }))?;
    let rec_sig = sign_internal_request(
        BRIDGE,
        "POST",
        "/workflows/start",
        &rec_body,
        unix_secs_now(),
    );
    s.http
        .post(format!("http://{}/workflows/start", cancel_worker.addr))
        .header("x-archway-org-id", ORG)
        .header("x-archway-internal-signature", rec_sig)
        .header("content-type", "application/json")
        .body(rec_body)
        .send()
        .await?
        .error_for_status()?;
    let rec_handle = cancel_worker
        .client
        .get_workflow_handle::<FlowRun>("code-after-cancel");
    let rec_out = timeout(DEADLINE, rec_handle.get_result(Default::default())).await??;
    assert_eq!(rec_out["status"], "succeeded");
    assert_eq!(rec_out["output"], json!({"recovered": 42}));
    cancel_worker.shutdown().await?;
    Ok(())
}

fn draft_flow(pin: &str, with_agent: bool) -> Value {
    let mut nodes = Vec::new();
    let args = if with_agent {
        nodes.push(json!({"id":"draft_agent","type":"agent","instructions":"Draft a support note",
            "input":{"orderId":{"$expr":"trigger.orderId"}},"allowedTools":[READ],"maxSteps":3,"timeoutMs":5000,"outputSchema":schema()}));
        json!({"orderId":{"$expr":"steps.draft_agent.output.orderId"},"note":{"$expr":"steps.draft_agent.output.note"}})
    } else {
        json!({"orderId":"order-42","note":"Signal wakeup"})
    };
    nodes.push(json!({"id":"review","type":"approval","ledgerAction":"support.add_note","risk":"high",
        "target":"order:42","input":args,"governedTool":WRITE,"governedSchemaHash":pin,"governedArgs":args}));
    nodes.push(json!({"id":"write","type":"connect_tool","tool":WRITE,"schemaHash":pin,"sideEffects":"non_idempotent",
        "warrantRef":{"$expr":"steps.review.output.warrant"},"idempotencyKey":{"$expr":"steps.review.output.warrant.actionId"},"args":args}));
    flow(nodes)
}

async fn governed(s: &Suite, connect: &Connect, pin: &str) -> Result<()> {
    for (id, with_agent, note) in [
        ("agent-draft", true, "Approved draft"),
        ("signal-wakeup", false, "Signal wakeup"),
    ] {
        let before = connect.count(WRITE);
        s.start(
            ORG,
            id,
            draft_flow(pin, with_agent),
            json!({"orderId":"order-42"}),
        )
        .await?;
        let (action, start) = s.approve(id).await?;
        let result = s.result(id).await?;
        let elapsed = start.elapsed();
        assert_eq!(result, Ok(json!({"added":true})));
        assert_eq!(connect.count(WRITE), before + 1);
        assert_eq!(
            connect.args(WRITE)[before],
            json!({"orderId":"order-42","note":note})
        );
        assert_eq!(
            connect.keys(WRITE)[before],
            (Some(action.clone()), Some(action.clone()))
        );
        assert_eq!(s.ledger.completion(&action).body["outcome"], "succeeded");
        assert!(s.ledger.verifications(&action) >= 2);
        let history = s.replay(id).await?;
        assert!(history.events().iter().any(|event| matches!(&event.attributes,
            Some(Attributes::WorkflowExecutionSignaledEventAttributes(sig)) if sig.signal_name == "ledger.decision")));
        if !with_agent {
            assert!(
                elapsed < Duration::from_millis(2000),
                "decision took {elapsed:?} with a 60s poll"
            );
            eprintln!("Signed decision to sealed workflow completion took {elapsed:?}");
        }
    }
    Ok(())
}

fn echo_config() -> Result<RunnerConfig> {
    let mut echo = AllowedBinary::new(std::fs::canonicalize("/bin/echo")?);
    echo.expected_sha256 = Some(hex::encode(Sha256::digest(std::fs::read("/bin/echo")?)));
    Ok(RunnerConfig::new(
        RunnerQueueConfig::new(QUEUE, ORG)?,
        BinaryAllowlist::from([("echo".to_owned(), echo)]),
    ))
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn linux_sandbox_is_mandatory_by_default_on_macos() -> Result<()> {
    use flows_runner_archd::{
        ArchdCliRunner, CliError, CliExecutionRequest, CliWarrant, probe_linux_isolation,
    };
    use flows_worker::activities::LedgerCliWarrantVerifier;
    assert!(matches!(
        probe_linux_isolation(),
        Err(CliError::IsolationUnavailable { .. })
    ));
    let config = echo_config()?;
    assert_eq!(
        config.isolation_policy,
        IsolationPolicy::RequireLinuxSandbox
    );
    let dir = tempfile::tempdir()?;
    let journal = RunJournal::new(dir.path().join("probe.jsonl"));
    let args = vec!["phase2-cli-ok".to_owned()];
    let warrant = CliWarrant {
        action_id: "probe".into(),
        org_id: ORG.into(),
        risk: "high".into(),
        payload_sha256: cli_payload_sha256(ORG, QUEUE, "echo", &args)?,
        warrant_token: "unused".into(),
        expires_at_unix: u64::MAX,
    };
    let req = CliExecutionRequest::new(&config.queue, "echo", args, warrant);
    let verifier =
        LedgerCliWarrantVerifier::new(ActionLedgerClient::new("http://127.0.0.1:0", LEDGER)?);
    let runner = ArchdCliRunner::new(
        config,
        journal.clone(),
        Arc::new(verifier),
        Arc::new(NoopCredentialProvider),
    );
    assert!(matches!(
        runner.execute(req).await,
        Err(CliError::IsolationUnavailable { .. })
    ));
    assert!(journal.read_entries()?.is_empty());
    Ok(())
}

fn cli_flow(queue: &str, argument: &str, warrant_ref: bool) -> Value {
    let args = vec!["phase2-cli-ok".to_owned()];
    let digest = cli_payload_sha256(ORG, QUEUE, "echo", &args).unwrap();
    let approval = json!({"id":"review","type":"approval","ledgerAction":"runner.echo","target":"runner:echo","risk":"high",
        "input":{"runnerQueue":QUEUE,"binaryId":"echo","args":args,"cliPayloadSha256":digest}});
    let mut cli = json!({"id":"command","type":"cli","runnerQueue":queue,"risk":"high","binaryId":"echo","args":[argument],
        "sideEffects":"non_idempotent","idempotencyKey":{"$expr":"steps.review.output.warrant.actionId"},"retry":{"maxAttempts":4}});
    if warrant_ref {
        cli["warrantRef"] = json!({"$expr":"steps.review.output.warrant"});
    }
    flow(vec![approval, cli])
}

fn cli_dispatches(history: &ReplayHistory) -> usize {
    history
        .events()
        .iter()
        .filter(|event| {
            let Some(Attributes::ActivityTaskScheduledEventAttributes(task)) = &event.attributes
            else {
                return false;
            };
            if task
                .activity_type
                .as_ref()
                .is_none_or(|ty| ty.name != "cli.run")
            {
                return false;
            }
            assert_eq!(task.task_queue.as_ref().unwrap().name, QUEUE);
            assert_eq!(task.schedule_to_start_timeout.as_ref().unwrap().seconds, 30);
            assert_eq!(task.retry_policy.as_ref().unwrap().maximum_attempts, 1);
            true
        })
        .count()
}

async fn cli(s: &Suite, journal: &RunJournal) -> Result<()> {
    for (id, definition, code) in [
        (
            "missing",
            cli_flow(QUEUE, "phase2-cli-ok", false),
            "CLI_WARRANT_MISSING",
        ),
        (
            "cross-org",
            cli_flow("flows-runner-org-other", "phase2-cli-ok", true),
            "CLI_QUEUE_MISMATCH",
        ),
        (
            "tampered",
            cli_flow(QUEUE, "tampered", true),
            "CLI_WARRANT_PAYLOAD_MISMATCH",
        ),
    ] {
        s.start(ORG, id, definition, json!({})).await?;
        let (action, _) = s.approve(id).await?;
        let history = s.failed(id, code).await?;
        assert_eq!(cli_dispatches(&history), 0);
        assert_eq!(s.ledger.verifications(&action), 0);
        assert_eq!(s.ledger.attempts(&action), 0);
        assert!(journal.read_entries()?.is_empty());
    }

    s.start(
        ORG,
        "echo",
        cli_flow(QUEUE, "phase2-cli-ok", true),
        json!({}),
    )
    .await?;
    let (action, _) = s.approve("echo").await?;
    let result = s.result("echo").await?.unwrap();
    assert_eq!(result["stdout"], "phase2-cli-ok\n");
    assert_eq!(result["stderr"], "");
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["actionId"], action);
    assert_eq!(cli_dispatches(&s.replay("echo").await?), 1);
    let receipt = s.ledger.completion(&action);
    assert_eq!(receipt.body["outcome"], "succeeded");
    assert_eq!(result["receiptId"], receipt.id);
    let entries = journal.read_entries()?;
    assert_eq!(
        entries.iter().map(|entry| entry.state).collect::<Vec<_>>(),
        [
            JournalState::Started,
            JournalState::Succeeded,
            JournalState::Sealed
        ]
    );
    assert!(
        entries
            .iter()
            .all(|entry| entry.action_id == action && entry.run_id == result["runId"])
    );
    let receipts = s.client.list_receipts().await?;
    assert_eq!(
        verify_receipt_chain(ORG, &receipts)?.head_seq,
        receipts.len() as u64
    );
    Ok(())
}

fn read_flow(pin: &str, attempts: u32) -> Value {
    flow(vec![
        json!({"id":"read","type":"connect_tool","tool":READ,"schemaHash":pin,
        "args":{"orderId":{"$expr":"trigger.orderId"}},"sideEffects":"none","retry":{"maxAttempts":attempts,"initialIntervalMs":20}}),
    ])
}

async fn fairness(s: &Suite, pin: &str, noisy: &InFlight, quiet: &InFlight) -> Result<()> {
    let start = Instant::now();
    let runs = try_join_all((0..20).map(|i| async move {
        let org = if i < 16 { NOISY } else { QUIET };
        let id = format!("burst-{i}");
        s.start(org, &id, read_flow(pin, 1), json!({"orderId":id}))
            .await?;
        let result = s.result(&id).await?;
        let elapsed = start.elapsed();
        assert_eq!(
            result,
            Ok(json!({"org":org,"orderId":id,"found":true})),
            "{id}"
        );
        Result::Ok((org, id, elapsed))
    }))
    .await?;
    let last = |org| {
        runs.iter()
            .filter(|(name, _, _)| *name == org)
            .map(|(_, _, d)| *d)
            .max()
            .unwrap()
    };
    let peak = noisy.peak.load(Ordering::SeqCst);
    assert!((1..=2).contains(&peak));
    assert!((1..=2).contains(&quiet.peak.load(Ordering::SeqCst)));
    assert!(
        last(QUIET) < last(NOISY),
        "quiet {:?}, noisy {:?}",
        last(QUIET),
        last(NOISY)
    );
    eprintln!(
        "20 runs completed with noisy peak {peak}, quiet last {:?}, noisy last {:?}",
        last(QUIET),
        last(NOISY)
    );
    for (_, id, _) in runs {
        s.replay(&id).await?;
    }
    Ok(())
}

async fn strict_rate(s: &Suite, pin: &str) -> Result<()> {
    for attempts in [1, 10] {
        let runs = try_join_all((0..4).map(|i| async move {
            let id = format!("rate-{attempts}-{i}");
            s.start(ORG, &id, read_flow(pin, attempts), json!({"orderId":id}))
                .await?;
            let outcome = s.result(&id).await?;
            Result::Ok((id, outcome))
        }))
        .await?;
        let mut limited = 0;
        let mut retried = false;
        for (id, result) in runs {
            match result {
                Ok(value) => assert_eq!(value, json!({"orderId":id,"found":true})),
                Err(code) => {
                    assert_eq!(code, "CONNECTOR_RATE_LIMITED");
                    limited += 1;
                }
            }
            let history = s.replay(&id).await?;
            for event in history.events() {
                if let Some(Attributes::ActivityTaskStartedEventAttributes(started)) = &event.attributes
                    && started.attempt > 1
                    && history.events().iter().any(|e| e.event_id == started.scheduled_event_id
                        && matches!(&e.attributes,Some(Attributes::ActivityTaskScheduledEventAttributes(a))
                            if a.activity_type.as_ref().is_some_and(|t| t.name == "connect.invoke_tool_with_meta"))) {
                    retried = true;
                    assert_eq!(started.last_failure.as_ref().unwrap().message, "CONNECTOR_RATE_LIMITED");
                }
            }
        }
        if attempts == 1 {
            assert!((1..4).contains(&limited));
            assert!(!retried);
        } else {
            assert_eq!(limited, 0);
            assert!(
                retried,
                "expected a rate-limited activity to retry and succeed"
            );
        }
    }
    Ok(())
}

#[test]
fn phase_two_definitions_pass_kernel_and_secret_validation() {
    let pin = format!("sha256:{}", "1".repeat(64));
    for (_, node, _, _) in code_nodes() {
        validate(&flow(vec![node]));
    }
    for definition in [
        spin(false),
        spin(true),
        draft_flow(&pin, true),
        draft_flow(&pin, false),
        cli_flow(QUEUE, "phase2-cli-ok", true),
        cli_flow(QUEUE, "phase2-cli-ok", false),
        cli_flow("flows-runner-org-other", "phase2-cli-ok", true),
        read_flow(&pin, 1),
        read_flow(&pin, 10),
    ] {
        validate(&definition);
    }
}

fn endpoint(connect: &Connect) -> ConnectEndpoint {
    ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wave2_4_phase2_e2e() -> Result<()> {
    let (_temporal, temporal_address) = Temporal::start().await?;
    let ledger = Ledger::new(ORG, LEDGER);
    let records = Records::default();
    let app = Router::new()
        .route("/internal/runs/{run}/steps", post(record))
        .route(AGENT_PATH, post(agent))
        .with_state(records.clone())
        .merge(ledger.router());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let demo = Connect::start(ORG).await;
    let pins = demo.pins().await;
    let noisy = Arc::new(InFlight::default());
    let quiet = Arc::new(InFlight::default());
    let noisy_server = Connect::start_with_tracker(NOISY, Some(noisy.clone())).await;
    let quiet_server = Connect::start_with_tracker(QUIET, Some(quiet.clone())).await;
    noisy_server.delay(READ, Duration::from_millis(120));
    quiet_server.delay(READ, Duration::from_millis(10));
    let resolver = ConnectEndpointResolver::new()
        .with_binding(ORG, PROFILE, endpoint(&demo))
        .with_binding(NOISY, PROFILE, endpoint(&noisy_server))
        .with_binding(QUIET, PROFILE, endpoint(&quiet_server));
    let services = WorkerServices {
        agent_executor: Some(Arc::new(HttpAgentExecutor::new(&base, INTERNAL)?)),
        tenant_limiter: TenantConcurrencyLimiter::new(2, 16),
        tenant_acquire_timeout: Duration::from_secs(15),
        connector_rate_limiter: ConnectorRateLimiter::new(100.0, 500.0),
        ..WorkerServices::default()
    };
    let mut config = WorkerConfig {
        temporal_address: temporal_address.clone(),
        namespace: "default".into(),
        task_queue: "flows-main".into(),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        internal_secret: INTERNAL.into(),
        control_plane_url: base.clone(),
        connect_resolver: Some(resolver),
        connect_token: String::new(),
        connect_url: String::new(),
        ledger_url: base.clone(),
        ledger_token: LEDGER.into(),
        poll_interval_sec: Some(60),
        activity_timeout_sec: Some(20),
        services,
    };
    let mut suite = Suite {
        worker: start_worker_and_bridge(config.clone()).await?,
        http: reqwest::Client::builder().timeout(DEADLINE).build()?,
        records,
        ledger,
        client: ActionLedgerClient::new(&base, LEDGER)?,
        replay: WorkflowReplayer::new(
            WorkflowReplayerOptions::new()
                .register_workflow::<FlowRun>()?
                .register_workflow::<flows_worker::workflow::FlowRunV2>()?
                .register_workflow::<flows_worker::workflow::FlowBatchChild>()?
                .register_workflow::<flows_worker::workflow::FlowBatchChildV2>()?
                .build(),
        )?,
    };
    let dir = tempfile::tempdir()?;
    let journal = RunJournal::new(dir.path().join("runner.jsonl"));
    let mut runner_config = echo_config()?;
    runner_config.isolation_policy = IsolationPolicy::ExplicitHostDevOnly;
    let runner = start_cli_runner_worker(CliRunnerWorkerConfig {
        temporal_address,
        namespace: "default".into(),
        runner_config,
        journal: journal.clone(),
        ledger_url: base,
        ledger_token: LEDGER.into(),
        credentials: Arc::new(NoopCredentialProvider),
    })
    .await?;

    code(&suite, &*config.services.blob_store, &config).await?;
    governed(&suite, &demo, &pins[WRITE]).await?;
    cli(&suite, &journal).await?;
    runner.shutdown().await?;
    fairness(&suite, &pins[READ], &noisy, &quiet).await?;
    assert_eq!(noisy_server.count(READ), 16);
    assert_eq!(quiet_server.count(READ), 4);
    suite.worker.shutdown().await?;

    config.services.connector_rate_limiter = ConnectorRateLimiter::new(1.0, 5.0);
    config.task_queue = "flows-rate".into();
    suite.worker = start_worker_and_bridge(config).await?;
    strict_rate(&suite, &pins[READ]).await?;
    suite.worker.shutdown().await?;
    server.abort();
    Ok(())
}
