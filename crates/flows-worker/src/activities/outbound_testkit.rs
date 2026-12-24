use std::{
    collections::BTreeSet,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use flows_data::BlobStore;
use flows_http::{DnsResolver, HttpError, SecretResolver, SecretValue, SsrfPolicy};
use temporalio_sdk::activities::ActivityError;

use super::{FlowActivities, WorkerServices};
use crate::{
    connect::ConnectClient, control_plane::ControlPlaneClient, ledger::ActionLedgerClient,
    outbound::OutboundHttp,
};

pub const API_KEY: &str = "sk-test-0123456789abcdefghij";

#[derive(Clone, Debug)]
pub struct Seen {
    pub method: Method,
    pub path: String,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

pub type Reply =
    Arc<dyn Fn(&Seen) -> (StatusCode, Vec<(&'static str, String)>, Vec<u8>) + Send + Sync>;

#[derive(Clone)]
struct MockState {
    seen: Arc<Mutex<Vec<Seen>>>,
    reply: Reply,
}

pub struct Mock {
    pub addr: SocketAddr,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Mock {
    pub fn url(&self, path: &str) -> String {
        format!("http://mock.test:{}{path}", self.addr.port())
    }

    pub fn requests(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

async fn handle(
    State(state): State<MockState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let seen = Seen {
        method,
        path: uri.path().to_owned(),
        headers,
        body: body.to_vec(),
    };
    let (status, headers, body) = (state.reply)(&seen);
    state.seen.lock().unwrap().push(seen);
    let mut response = (status, body).into_response();
    for (name, value) in headers {
        response.headers_mut().insert(name, value.parse().unwrap());
    }
    response
}

pub async fn mock(reply: Reply) -> Mock {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new().fallback(handle).with_state(MockState {
        seen: seen.clone(),
        reply,
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    Mock { addr, seen }
}

pub fn json_reply(status: u16, body: serde_json::Value) -> Reply {
    Arc::new(move |_| {
        (
            StatusCode::from_u16(status).unwrap(),
            vec![("content-type", "application/json".to_owned())],
            serde_json::to_vec(&body).unwrap(),
        )
    })
}

struct StubSecrets;

#[async_trait]
impl SecretResolver for StubSecrets {
    async fn resolve_for_host(
        &self,
        _org_id: &str,
        secret_ref: &str,
        _target_host: &str,
    ) -> Result<SecretValue, HttpError> {
        if secret_ref.starts_with("connect:primary/") {
            Ok(SecretValue::new(API_KEY))
        } else {
            Err(HttpError::SecretResolutionFailed)
        }
    }
}

struct MockDns(Vec<SocketAddr>);

#[async_trait]
impl DnsResolver for MockDns {
    async fn resolve(&self, _host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
        let found: Vec<_> = self
            .0
            .iter()
            .copied()
            .filter(|a| a.port() == port)
            .collect();
        if found.is_empty() {
            Err(HttpError::DnsResolutionFailed)
        } else {
            Ok(found)
        }
    }
}

pub fn outbound_for(addrs: &[SocketAddr]) -> OutboundHttp {
    OutboundHttp::new()
        .with_ssrf_policy(SsrfPolicy {
            allow_insecure_http_for_test: true,
            allowed_test_addrs: addrs.iter().copied().collect::<BTreeSet<_>>(),
            max_redirects: 5,
        })
        .with_dns_resolver(Arc::new(MockDns(addrs.to_vec())))
        .with_secret_resolver(Arc::new(StubSecrets))
}

pub fn strict_activities() -> FlowActivities {
    let services = WorkerServices {
        outbound: OutboundHttp::new().with_secret_resolver(Arc::new(StubSecrets)),
        ..WorkerServices::default()
    };
    FlowActivities::new(
        &services,
        ConnectClient::new("", ""),
        ActionLedgerClient::new("", "").unwrap(),
        ControlPlaneClient::new("", "").unwrap(),
    )
}

pub fn flow_activities(
    addrs: &[SocketAddr],
    blob_store: Option<Arc<dyn BlobStore>>,
) -> FlowActivities {
    let mut services = WorkerServices {
        outbound: outbound_for(addrs),
        ..WorkerServices::default()
    };
    if let Some(store) = blob_store {
        services.blob_store = store;
    }
    FlowActivities::new(
        &services,
        ConnectClient::new("", ""),
        ActionLedgerClient::new("", "").unwrap(),
        ControlPlaneClient::new("", "").unwrap(),
    )
}

pub fn expect_code<T>(result: Result<T, ActivityError>, code: &str, permanent: bool) {
    let Err(ActivityError::Application(error)) = result else {
        panic!("expected {code}");
    };
    assert_eq!(error.type_name(), Some(code));
    assert_eq!(error.is_non_retryable(), permanent);
}
