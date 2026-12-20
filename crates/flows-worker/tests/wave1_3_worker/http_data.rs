use std::{
    fs,
    net::SocketAddr,
    path::Path,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    http::HeaderMap,
    response::Redirect,
    routing::{get, post},
};
use flows_data::{BlobRefEnvelope, BlobStore, externalize_if_large, hydrate_if_ref};
use flows_http::{
    DnsResolver, HttpClient, HttpClientConfig, HttpError, SecretResolver, SecretValue, SsrfPolicy,
};
use prost::Message;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use temporalio_common::protos::temporal::api::history::v1::History;
use tokio::{net::TcpListener, task::JoinHandle};

use super::{Attributes, Harness, ORG, Run, TestResult, assert_no_retry, failed, flow};

const RESOLVED: &str = "synthetic-resolved-inside-activity";
const MARKER: &str = "outside-temporal-only";

struct Resolver(SocketAddr);

#[async_trait]
impl DnsResolver for Resolver {
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
        if host == "orders.test" && port == self.0.port() {
            Ok(vec![self.0])
        } else {
            Err(HttpError::DnsResolutionFailed)
        }
    }
}

#[async_trait]
impl SecretResolver for Resolver {
    async fn resolve(&self, org_id: &str, secret_ref: &str) -> Result<SecretValue, HttpError> {
        if org_id == ORG && secret_ref == "vault:orders/key" {
            Ok(SecretValue::new(RESOLVED))
        } else {
            Err(HttpError::SecretResolutionFailed)
        }
    }
}

pub(super) struct Mock {
    addr: SocketAddr,
    writes: Arc<Mutex<Vec<Value>>>,
    server: JoinHandle<()>,
}

impl Drop for Mock {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Mock {
    pub(super) async fn start() -> TestResult<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let writes = Arc::new(Mutex::new(Vec::new()));
        let received = writes.clone();
        let router = Router::new()
            .route(
                "/orders",
                get(|| async {
                    let mut rows = vec![
                        json!({"id":1,"score":501}),
                        json!({"id":2,"score":502}),
                        json!({"id":1,"score":999}),
                    ];
                    rows.extend((3..131).map(|id| {
                        json!({
                            "id":id,"score":id,"data":MARKER.repeat(450)
                        })
                    }));
                    Json(json!({"batch":"A","rows":rows}))
                }),
            )
            .route(
                "/auth",
                get(|headers: HeaderMap| async move {
                    let valid = headers
                        .get("authorization")
                        .is_some_and(|value| value == format!("Bearer {RESOLVED}").as_str())
                        && headers
                            .get("x-account")
                            .is_some_and(|value| value == "store-a");
                    ([("x-test", "orders")], Json(json!({"verified":valid})))
                }),
            )
            .route(
                "/metadata",
                get(|| async { Redirect::temporary("http://169.254.169.254/latest/meta-data") }),
            )
            .route(
                "/loopback",
                get(|| async { Redirect::temporary("http://127.0.0.1/private") }),
            )
            .route(
                "/write",
                post(move |headers: HeaderMap, Json(body): Json<Value>| {
                    let key = headers.get("idempotency-key").and_then(|v| v.to_str().ok());
                    received
                        .lock()
                        .unwrap()
                        .push(json!({"key":key,"body":body}));
                    // Make the client hit a retryable timeout after accepting the write.
                    std::future::pending::<()>()
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Ok(Self {
            addr,
            writes,
            server,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("http://orders.test:{}{path}", self.addr.port())
    }

    pub(super) fn client(&self) -> Result<HttpClient, HttpError> {
        let resolver = Arc::new(Resolver(self.addr));
        Ok(HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [self.addr].into(),
                ..SsrfPolicy::default()
            },
            timeout_ms: 1000,
            ..HttpClientConfig::default()
        })?
        .with_dns_resolver(resolver.clone())
        .with_secret_resolver(resolver))
    }
}

fn history_bytes(run: &Run) -> Vec<u8> {
    History {
        events: run.history.events().to_vec(),
    }
    .encode_to_vec()
}

fn contains(bytes: &[u8], pattern: &str) -> bool {
    bytes
        .windows(pattern.len())
        .any(|s| s == pattern.as_bytes())
}

pub(super) async fn pipeline(
    h: &Harness,
    mock: &Mock,
    store: &dyn BlobStore,
    root: &Path,
) -> TestResult<()> {
    let baseline = externalize_if_large(
        store,
        ORG,
        json!([{"id":1,"score":500,"batch":"A"},{"id":2,"score":502,"batch":"A"},{"id":3}]),
        0,
    )
    .await?;
    let definition = flow(json!([
        {"id":"load","type":"http_request","method":"GET","url":mock.url("/orders")},
        {"id":"split","type":"split_out","source":{"$expr":"steps.load.output"},
         "path":"body.rows","includeParentFields":["body.batch"],"maxItems":131},
        {"id":"unique","type":"dedupe","input":{"$expr":"steps.split.output"},
         "keyExpr":{"$expr":"loop.item.id"}},
        {"id":"ranked","type":"sort","items":{"$expr":"steps.unique.output"},
         "keys":[{"field":"score","direction":"desc"}]},
        {"id":"count","type":"aggregate","input":{"$expr":"steps.ranked.output"},"spec":{"op":"count"}},
        {"id":"page","type":"limit","input":{"$expr":"steps.ranked.output"},
         "offset":0,"limit":{"$expr":"trigger.count"}},
        {"id":"total","type":"aggregate","items":{"$expr":"steps.page.output"},"op":"sum","field":"score"},
        {"id":"diff","type":"compare_datasets","left":{"$expr":"steps.page.output"},
         "right":{"$expr":"trigger.baseline"},"keyField":"id"},
        {"id":"report","type":"transform","input":{"$expr":"steps.diff.output"},
         "pick":["changed","same","only_in_b"],"omit":["only_in_b"],
         "fields":{"sum":{"$expr":"steps.total.output"}},"merge":[{"source":"orders"}],
         "rename":{"same":"unchanged"}}
    ]));
    let run = h
        .run(
            "blob-pipeline",
            definition,
            json!({"count":2, "baseline":baseline}),
        )
        .await?;
    let history = history_bytes(&run);
    assert!(
        history.len() < 128 * 1024,
        "history grew to {} bytes",
        history.len()
    );
    assert!(!contains(&history, MARKER));
    assert!(!serde_json::to_string(&run.records)?.contains(MARKER));
    for node in ["load", "split", "unique", "ranked"] {
        let value = &run.step(node)["output_json"];
        let envelope: BlobRefEnvelope = serde_json::from_value(value.clone())?;
        assert_eq!(envelope.blob_ref.org_id, ORG);
        assert!(envelope.blob_ref.bytes > 1024 * 1024);
        assert!(serde_json::to_vec(value)?.len() < 256);
        // Verify the actual Temporal activity result, independently of the step projection.
        assert!(
            run.history.events().iter().any(|event| {
                let Some(Attributes::ActivityTaskCompletedEventAttributes(task)) =
                    &event.attributes
                else {
                    return false;
                };
                task.result.as_ref().is_some_and(|result| {
                    result.payloads.len() == 1
                        && result.payloads[0].data.len() < 256
                        && serde_json::from_slice::<Value>(&result.payloads[0].data)
                            .as_ref()
                            .ok()
                            == Some(value)
                })
            }),
            "missing envelope for {node}"
        );
    }
    let ranked = run.step("ranked")["output_json"].clone();
    let rows = hydrate_if_ref(store, ORG, ranked.clone()).await?;
    assert_eq!(rows.as_array().unwrap().len(), 130);
    assert_eq!(rows[2]["id"], 130);
    assert_eq!(run.step("count")["output_json"], 130);
    let first = json!({"id":2,"score":502,"batch":"A"});
    let second = json!({"id":1,"score":501,"batch":"A"});
    let changed = json!([{"key":1,"before":second,"after":{"id":1,"score":500,"batch":"A"}}]);
    assert_eq!(run.step("page")["output_json"], json!([first, second]));
    assert_eq!(run.step("total")["output_json"], 1003);
    assert_eq!(
        run.step("diff")["output_json"],
        json!({
            "only_in_a":[], "only_in_b":[{"id":3}], "same":[first], "changed":changed
        })
    );
    assert_eq!(
        run.output,
        json!({
            "source":"orders", "sum":1003, "unchanged":[first], "changed":changed
        })
    );

    let limit =
        flow(json!([{"id":"page","type":"limit","items":{"$expr":"trigger.rows"},"count":1}]));
    let mut foreign = ranked.clone();
    foreign["$blobRef"]["orgId"] = json!("another-org");
    let mut length = ranked.clone();
    length["$blobRef"]["bytes"] = json!(1);
    for (id, rows, code) in [
        ("wrong-org", foreign, "CROSS_ORG_ACCESS"),
        ("wrong-length", length, "INTEGRITY_MISMATCH"),
    ] {
        h.start(id, limit.clone(), json!({"rows":rows}), json!({}))
            .await?;
        failed(h, id, code).await?;
    }

    // Change exactly one digit without changing length or JSON validity.
    let path = root
        .join(hex::encode(Sha256::digest(ORG)))
        .join(ranked["$blobRef"]["storageKey"].as_str().unwrap());
    let mut bytes = fs::read(&path)?;
    let digit = bytes.iter_mut().find(|b| b.is_ascii_digit()).unwrap();
    *digit = if *digit == b'1' { b'2' } else { b'1' };
    fs::write(path, bytes)?;
    h.start("tampered", limit, json!({"rows":ranked}), json!({}))
        .await?;
    failed(h, "tampered", "INTEGRITY_MISMATCH").await?;

    let dedupe = flow(
        json!([{"id":"unique","type":"dedupe","items":{"$expr":"trigger.rows"},
         "scopeKey":"orders","ttlSec":3600,"field":"id"}]),
    );
    for (id, rows, expected) in [
        ("first-batch", json!([{"id":1},{"id":1}]), json!([{"id":1}])),
        ("next-batch", json!([{"id":1},{"id":2}]), json!([{"id":2}])),
    ] {
        let run = h.run(id, dedupe.clone(), json!({"rows":rows})).await?;
        assert_eq!(run.output, expected);
    }
    Ok(())
}

pub(super) async fn http(h: &Harness, mock: &Mock, store: &dyn BlobStore) -> TestResult<()> {
    let definition = flow(json!([{
        "id":"fetch","type":"http_request","method":"GET","url":{"$expr":"trigger.url"},
        "headers":{"Authorization":{"$secretRef":"vault:orders/key","prefix":"Bearer "},
                   "X-Account":{"$expr":"trigger.account"}}
    }]));
    let run = h
        .run(
            "authenticated",
            definition,
            json!({"url":mock.url("/auth"),"account":"store-a"}),
        )
        .await?;
    assert_eq!(run.output["status"], 200);
    assert_eq!(run.output["body"], json!({"verified":true}));
    assert_eq!(run.output["headers"]["x-test"], "orders");
    assert_eq!(run.output["trace"]["redirects"], 0);
    let history = history_bytes(&run);
    assert!(!contains(&history, RESOLVED));
    let input = run
        .history
        .events()
        .iter()
        .find_map(|event| match &event.attributes {
            Some(Attributes::ActivityTaskScheduledEventAttributes(task))
                if task.activity_type.as_ref()?.name == "http.request" =>
            {
                Some(&task.input.as_ref()?.payloads.first()?.data)
            }
            _ => None,
        })
        .unwrap();
    let input: Value = serde_json::from_slice(input)?;
    assert!(
        input["headers"]
            .as_object()
            .unwrap()
            .values()
            .any(|spec| { spec == &json!({"$secretRef":"vault:orders/key","prefix":"Bearer "}) })
    );

    for id in ["metadata", "loopback"] {
        let definition = flow(json!([{
            "id":"blocked","type":"http_request","method":"GET","url":mock.url(&format!("/{id}"))
        }]));
        h.start(id, definition, json!({}), json!({})).await?;
        failed(h, id, "SSRF_BLOCKED").await?;
    }

    let order = externalize_if_large(store, ORG, json!({"id":42}), 0).await?;
    let write = flow(json!([
        {"id":"write","type":"http_request","method":"POST","sideEffects":"idempotent","url":mock.url("/write"),
         "idempotencyKey":{"$expr":"trigger.id"},"body":{"order":{"$expr":"trigger.order"}},
         "retry":{"maxAttempts":5},"onError":{"strategy":"continue"}},
        {"id":"result","type":"transform","output":{"$expr":"steps.write.error.code"}}
    ]));
    let run = h
        .run("post-timeout", write, json!({"id":"once","order":order}))
        .await?;
    assert_eq!(run.output, "TIMEOUT");
    assert_no_retry(&run, "http.request");
    assert_eq!(
        *mock.writes.lock().unwrap(),
        [json!({"key":"once","body":{"order":{"id":42}}})]
    );
    Ok(())
}
