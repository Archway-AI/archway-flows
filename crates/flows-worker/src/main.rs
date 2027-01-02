use std::{collections::BTreeMap, env, ffi::OsString, sync::Arc, time::Duration};

use flows_worker::{
    activities::HttpAgentExecutor,
    bridge::{WorkerConfig, WorkerServices, start_worker_and_bridge},
    connect::{ConnectBindingStore, ConnectEndpoint, ConnectEndpointResolver},
    control_plane::{ControlPlaneClient, ControlPlaneDedupeStore},
    ledger::derive_standalone_approval_secret,
    secrets::{BoundSecret, BoundSecretSource, CompositeSecretResolver, normalize_allowed_hosts},
    shadow::ShadowSink,
    workflow::FlowRun,
};
use serde::Deserialize;
use tracing_subscriber::EnvFilter;

type Error = Box<dyn std::error::Error + Send + Sync>;

fn required(name: &str) -> Result<String, Error> {
    env::var(name)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| format!("{name} is required").into())
}

fn setting(name: &str, fallback: &str) -> String {
    env::var(name).unwrap_or_else(|_| fallback.to_owned())
}

const DEFAULT_TEMPORAL_TASK_QUEUE: &str = "archway-flows";
const DEFAULT_TEMPORAL_CONNECT_TIMEOUT_SEC: u64 = 15;
const MAX_TEMPORAL_CONNECT_TIMEOUT_SEC: u64 = 300;

fn optional_seconds(name: &str) -> Result<Option<u64>, std::num::ParseIntError> {
    env::var(name).ok().map(|s| s.parse()).transpose()
}

fn temporal_connect_timeout(raw: Option<u64>) -> Result<Duration, Error> {
    let secs = raw.unwrap_or(DEFAULT_TEMPORAL_CONNECT_TIMEOUT_SEC);
    if secs > MAX_TEMPORAL_CONNECT_TIMEOUT_SEC {
        return Err(format!(
            "ARCHWAY_FLOWS_TEMPORAL_CONNECT_TIMEOUT_SEC must be an integer from 0 to {MAX_TEMPORAL_CONNECT_TIMEOUT_SEC}"
        )
        .into());
    }
    Ok(Duration::from_secs(secs))
}

fn worker_services(
    threads: Option<&str>,
    cache_ttl_sec: Option<u64>,
) -> Result<WorkerServices, Error> {
    let worker_threads = threads
        .map(|value| {
            value
                .parse::<usize>()
                .ok()
                .filter(|count| (1..=64).contains(count))
                .ok_or("ARCHWAY_FLOWS_WORKER_THREADS must be an integer from 1 to 64")
        })
        .transpose()?;
    Ok(WorkerServices {
        worker_threads,
        connect_schema_cache_ttl: Some(Duration::from_secs(cache_ttl_sec.unwrap_or(0))),
        ..WorkerServices::default()
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    org_id: String,
    profile_slug: String,
    url: String,
    token_env: String,
}

fn connect_bindings(
    raw: Option<&str>,
    single_tenant_dev: bool,
    token: impl Fn(&str) -> Result<String, Error>,
) -> Result<Option<ConnectEndpointResolver>, Error> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        if single_tenant_dev {
            return Ok(None);
        }
        // Multi-tenant dynamic-only mode: control-plane bindings populate endpoints on demand.
        return Ok(Some(ConnectEndpointResolver::multi_tenant(BTreeMap::new())));
    };
    let entries: Vec<Binding> =
        serde_json::from_str(raw).map_err(|_| "invalid ARCHWAY_FLOWS_CONNECT_BINDINGS")?;
    let mut bindings = BTreeMap::new();
    for entry in entries {
        if !entry.token_env.starts_with("ARCHWAY_CONNECT_TOKEN_")
            || !entry
                .token_env
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err("expected an ARCHWAY_CONNECT_TOKEN_* environment reference".into());
        }
        let endpoint = ConnectEndpoint {
            url: entry.url,
            bearer: token(&entry.token_env)?,
        };
        if bindings
            .insert((entry.org_id, entry.profile_slug), endpoint)
            .is_some()
        {
            return Err("duplicate Connect binding".into());
        }
    }
    Ok(Some(ConnectEndpointResolver::multi_tenant(bindings)))
}

fn broker_bootstrap_endpoint(
    broker_url: &str,
    broker_token: &str,
    connect_url: &str,
    connect_token: &str,
) -> Option<ConnectEndpoint> {
    [(broker_url, broker_token), (connect_url, connect_token)]
        .into_iter()
        .find(|(url, token)| !url.trim().is_empty() && !token.trim().is_empty())
        .map(|(url, token)| ConnectEndpoint {
            url: url.trim().to_owned(),
            bearer: token.trim().to_owned(),
        })
}

fn wire_dynamic_bindings(
    resolver: ConnectEndpointResolver,
    control_plane_url: &str,
    internal_secret: &str,
    single_tenant_dev: bool,
    broker_endpoint: Option<ConnectEndpoint>,
) -> ConnectEndpointResolver {
    let resolver = resolver.with_loopback_endpoints(single_tenant_dev);
    let broker_base = match broker_endpoint {
        Some(endpoint) => resolver.clone().with_broker_fallback(endpoint),
        None => resolver.clone(),
    };
    let broker_resolver = Arc::new(CompositeSecretResolver::new(
        BTreeMap::new(),
        Some(Arc::new(broker_base)),
    ));
    resolver.with_dynamic_bindings(Arc::new(
        ConnectBindingStore::new(control_plane_url, internal_secret)
            .allow_loopback_endpoints(single_tenant_dev)
            .with_secret_resolver(broker_resolver),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretBinding {
    org_id: String,
    secret_ref: String,
    value_env: String,
    allowed_hosts: Vec<String>,
}

fn dev_secret_bindings(
    raw: Option<&str>,
    single_tenant_dev: bool,
) -> Result<BTreeMap<(String, String), BoundSecret>, Error> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(BTreeMap::new());
    };
    if !single_tenant_dev {
        return Err(
            "ARCHWAY_FLOWS_DEV_SECRET_BINDINGS is restricted to ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1; store third-party credentials in Archway Connect"
                .into(),
        );
    }
    let entries: Vec<SecretBinding> =
        serde_json::from_str(raw).map_err(|_| "invalid ARCHWAY_FLOWS_DEV_SECRET_BINDINGS")?;
    let mut bindings = BTreeMap::new();
    for entry in entries {
        if !(1..=128).contains(&entry.org_id.len())
            || !entry
                .org_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || !entry.value_env.starts_with("ARCHWAY_FLOWS_DEV_SECRET_")
            || entry.value_env == "ARCHWAY_FLOWS_DEV_SECRET_BINDINGS"
            || !entry
                .value_env
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        {
            return Err(
                "invalid ARCHWAY_FLOWS_DEV_SECRET_BINDINGS entry (expected ARCHWAY_FLOWS_DEV_SECRET_* env ref)"
                    .into(),
            );
        }
        let allowed_hosts = normalize_allowed_hosts(&entry.allowed_hosts)
            .map_err(|_| "invalid allowedHosts in ARCHWAY_FLOWS_DEV_SECRET_BINDINGS")?;
        if !entry.secret_ref.starts_with("env:") {
            return Err(
                "ARCHWAY_FLOWS_DEV_SECRET_BINDINGS only supports env:<NAME> local dev refs; connect: refs resolve via Archway Connect"
                    .into(),
            );
        }
        let secret_check = serde_json::json!({
            "nodes": [{
                "type": "http_request",
                "headers": { "Authorization": { "$secretRef": entry.secret_ref } }
            }]
        });
        if flows_kernel::validate::secrets::inspect(&secret_check).is_err() {
            return Err("invalid secretRef in ARCHWAY_FLOWS_DEV_SECRET_BINDINGS".into());
        }
        if bindings
            .insert(
                (entry.org_id, entry.secret_ref),
                BoundSecret {
                    source: BoundSecretSource::EnvVar(entry.value_env),
                    allowed_hosts,
                },
            )
            .is_some()
        {
            return Err("duplicate dev secret binding".into());
        }
    }
    Ok(bindings)
}

fn configure_blob_store(
    services: &mut WorkerServices,
    blob_dir: Option<OsString>,
    allow_in_memory: bool,
    single_tenant_dev: bool,
) -> Result<(), Error> {
    if let Some(dir) = blob_dir {
        if dir.is_empty() {
            return Err("ARCHWAY_FLOWS_BLOB_DIR cannot be empty".into());
        }
        services.blob_store = Arc::new(flows_data::LocalDiskBlobStore::new(dir));
        return Ok(());
    }
    if allow_in_memory {
        return Ok(());
    }
    if single_tenant_dev {
        services.blob_store = Arc::new(flows_data::LocalDiskBlobStore::new(".flows-blobs"));
        return Ok(());
    }
    Err("ARCHWAY_FLOWS_BLOB_DIR is required (or set ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1 for ephemeral dev)".into())
}

fn configure_dedupe_store(
    services: &mut WorkerServices,
    control_plane_url: &str,
    internal_secret: &str,
    allow_in_memory: bool,
    single_tenant_dev: bool,
) -> Result<(), Error> {
    if allow_in_memory {
        if !single_tenant_dev {
            return Err(
                "ARCHWAY_FLOWS_ALLOW_IN_MEMORY_DEDUPE=1 is restricted to ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1; shared control-plane deduplication is required for multi-worker atomicity and restart durability"
                    .into(),
            );
        }
        return Ok(());
    }
    let client = ControlPlaneClient::new(control_plane_url, internal_secret)?;
    services.dedupe_store = Arc::new(ControlPlaneDedupeStore::new(client));
    Ok(())
}

fn configure_shadow_sink(
    services: &mut WorkerServices,
    shadow_mode_raw: Option<&str>,
    shadow_sink_url_raw: Option<&str>,
) -> Result<(), Error> {
    let mode_flag = shadow_mode_raw.is_some_and(|raw| {
        matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    });
    let sink_url = shadow_sink_url_raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if !mode_flag && sink_url.is_none() {
        return Ok(());
    }
    services.shadow_sink = Some(ShadowSink::new(sink_url)?);
    Ok(())
}

fn configure_standalone_approvals(
    services: &mut WorkerServices,
    ledger_url: &str,
    ledger_token: &str,
    standalone_flag: Option<&str>,
    single_tenant_dev: bool,
    internal_secret: &str,
) -> Result<(), Error> {
    if !ledger_url.trim().is_empty() || !ledger_token.trim().is_empty() {
        services.standalone_approval_secret = None;
        return Ok(());
    }
    let enabled = match standalone_flag.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" => true,
            "0" | "false" | "no" => false,
            _ => {
                return Err(
                    "ARCHWAY_FLOWS_STANDALONE_APPROVALS must be 1/true/yes or 0/false/no".into(),
                );
            }
        },
        None => single_tenant_dev,
    };
    services.standalone_approval_secret =
        enabled.then(|| derive_standalone_approval_secret(internal_secret));
    Ok(())
}

fn parse_bool_env(name: &str, raw: Option<&str>) -> Result<bool, Error> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => match value.to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" => Ok(true),
            "0" | "false" | "no" => Ok(false),
            _ => Err(format!("{name} must be 1/true/yes or 0/false/no").into()),
        },
        None => Ok(false),
    }
}

fn parse_drain_unpatched_0b082ad0_live_attested(raw: Option<&str>) -> Result<bool, Error> {
    parse_bool_env("ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED", raw)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DrainQueueDecision {
    Disabled,
    DedicatedQueue,
    ConfirmedDefaultQueue,
}

fn resolve_task_queue(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        DEFAULT_TEMPORAL_TASK_QUEUE.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn validate_drain_0b082ad0_task_queue(
    drain_enabled: bool,
    task_queue: &str,
    confirm_default_queue_raw: Option<&str>,
) -> Result<DrainQueueDecision, Error> {
    if !drain_enabled {
        return Ok(DrainQueueDecision::Disabled);
    }
    let trimmed = task_queue.trim();
    let default_v2 = format!("{DEFAULT_TEMPORAL_TASK_QUEUE}:v2");
    let is_default_queue =
        trimmed.is_empty() || trimmed == DEFAULT_TEMPORAL_TASK_QUEUE || trimmed == default_v2;
    if !is_default_queue {
        return Ok(DrainQueueDecision::DedicatedQueue);
    }
    let confirmed = parse_bool_env(
        "ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE",
        confirm_default_queue_raw,
    )?;
    if !confirmed {
        return Err(
            "ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED=1 refuses to poll the default \"archway-flows\" task queue without explicit isolation confirmation because drain mode fails replay on pre-0b082ad0 (v0.1.0..d47b33c0) histories. Set a dedicated non-default TEMPORAL_TASK_QUEUE (for example TEMPORAL_TASK_QUEUE=archway-flows-drain-0b082ad0), or set ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1 only after pausing or separating pre-0b082ad0 workflows for a single-purpose cluster drain."
                .into(),
        );
    }
    Ok(DrainQueueDecision::ConfirmedDefaultQueue)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    flows_worker::init_crypto_provider();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    let internal_secret = required("ARCHWAY_FLOWS_INTERNAL_SECRET")?;
    let control_plane_url = setting("ARCHWAY_FLOWS_API_URL", "http://127.0.0.1:3000");
    let single_tenant_dev = env::var("ARCHWAY_FLOWS_SINGLE_TENANT_DEV").as_deref() == Ok("1");
    let bindings = env::var_os("ARCHWAY_FLOWS_CONNECT_BINDINGS")
        .map(|value| {
            value
                .into_string()
                .map_err(|_| "invalid ARCHWAY_FLOWS_CONNECT_BINDINGS")
        })
        .transpose()?;
    let connect_url = setting("ARCHWAY_CONNECT_URL", "");
    let connect_token = setting("ARCHWAY_CONNECT_TOKEN", "");
    let broker_endpoint = broker_bootstrap_endpoint(
        &setting("ARCHWAY_FLOWS_CREDENTIAL_BROKER_URL", ""),
        &setting("ARCHWAY_FLOWS_CREDENTIAL_BROKER_TOKEN", ""),
        &connect_url,
        &connect_token,
    );
    let connect_resolver = match connect_bindings(bindings.as_deref(), single_tenant_dev, required)?
    {
        Some(resolver) => Some(resolver),
        None if single_tenant_dev => Some(
            if connect_url.trim().is_empty() || connect_token.trim().is_empty() {
                ConnectEndpointResolver::multi_tenant(BTreeMap::new())
            } else {
                ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
                    url: connect_url.clone(),
                    bearer: connect_token.clone(),
                })
            },
        ),
        None => None,
    };
    let connect_resolver = connect_resolver.map(|resolver| {
        wire_dynamic_bindings(
            resolver,
            &control_plane_url,
            &internal_secret,
            single_tenant_dev,
            broker_endpoint.clone(),
        )
    });
    let mut services = worker_services(
        env::var("ARCHWAY_FLOWS_WORKER_THREADS").as_deref().ok(),
        optional_seconds("ARCHWAY_FLOWS_CONNECT_SCHEMA_CACHE_TTL_SEC")?,
    )?;
    services.temporal_connect_timeout = temporal_connect_timeout(optional_seconds(
        "ARCHWAY_FLOWS_TEMPORAL_CONNECT_TIMEOUT_SEC",
    )?)?;
    if env::var_os("ARCHWAY_FLOWS_SECRET_BINDINGS")
        .is_some_and(|v| !v.to_string_lossy().trim().is_empty())
    {
        return Err(
            "ARCHWAY_FLOWS_SECRET_BINDINGS is unsupported; store third-party credentials in Archway Connect (or use ARCHWAY_FLOWS_DEV_SECRET_BINDINGS in single-tenant dev)"
                .into(),
        );
    }
    let raw_dev_secret_bindings = env::var_os("ARCHWAY_FLOWS_DEV_SECRET_BINDINGS")
        .map(|value| {
            value
                .into_string()
                .map_err(|_| "invalid ARCHWAY_FLOWS_DEV_SECRET_BINDINGS")
        })
        .transpose()?;
    services.dev_secret_bindings =
        dev_secret_bindings(raw_dev_secret_bindings.as_deref(), single_tenant_dev)?;
    let allow_private_agent_http = single_tenant_dev
        || env::var("ARCHWAY_FLOWS_ALLOW_PRIVATE_AGENT_HTTP").as_deref() == Ok("1");
    if env::var_os("ARCHWAY_FLOWS_AGENT_WORKER_URL").is_some() {
        let url = required("ARCHWAY_FLOWS_AGENT_WORKER_URL")?;
        services.agent_executor = Some(Arc::new(HttpAgentExecutor::new_with_private_http(
            url,
            &internal_secret,
            allow_private_agent_http,
        )?));
    }
    if env::var_os("ARCHWAY_FLOWS_AGENT_TASK_QUEUE").is_some() {
        let queue = required("ARCHWAY_FLOWS_AGENT_TASK_QUEUE")?;
        if queue != "flows-agent" {
            return Err("ARCHWAY_FLOWS_AGENT_TASK_QUEUE must be flows-agent".into());
        }
        services.agent_task_queue = Some(queue);
    }
    configure_blob_store(
        &mut services,
        env::var_os("ARCHWAY_FLOWS_BLOB_DIR"),
        env::var("ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS").as_deref() == Ok("1"),
        single_tenant_dev,
    )?;
    configure_dedupe_store(
        &mut services,
        &control_plane_url,
        &internal_secret,
        env::var("ARCHWAY_FLOWS_ALLOW_IN_MEMORY_DEDUPE").as_deref() == Ok("1"),
        single_tenant_dev,
    )?;
    configure_shadow_sink(
        &mut services,
        env::var("ARCHWAY_FLOWS_SHADOW_MODE").as_deref().ok(),
        env::var("ARCHWAY_FLOWS_SHADOW_SINK_URL").as_deref().ok(),
    )?;
    if let Some(sink) = &services.shadow_sink {
        tracing::info!(
            sink_url = sink.sink_url().unwrap_or("local-log-only"),
            "Flows worker shadow-sink mode enabled; mutating HTTP and Connect steps will be intercepted"
        );
    }
    let ledger_url = setting("ACTION_LEDGER_URL", "");
    let ledger_token = setting("ACTION_LEDGER_API_KEY", "");
    configure_standalone_approvals(
        &mut services,
        &ledger_url,
        &ledger_token,
        env::var("ARCHWAY_FLOWS_STANDALONE_APPROVALS")
            .as_deref()
            .ok(),
        single_tenant_dev,
        &internal_secret,
    )?;
    if services.standalone_approval_secret.is_some() {
        tracing::info!(
            "ACTION_LEDGER_URL not set; standalone local approvals enabled (HMAC-signed local warrants)"
        );
    } else if ledger_url.trim().is_empty() && ledger_token.trim().is_empty() {
        tracing::info!(
            "ACTION_LEDGER_URL not set; running without Action Ledger (non-warranted flows only)"
        );
    }
    let task_queue =
        resolve_task_queue(&setting("TEMPORAL_TASK_QUEUE", DEFAULT_TEMPORAL_TASK_QUEUE));
    let drain_unpatched_0b082ad0 = parse_drain_unpatched_0b082ad0_live_attested(
        env::var("ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED")
            .as_deref()
            .ok(),
    )?;
    let drain_decision = validate_drain_0b082ad0_task_queue(
        drain_unpatched_0b082ad0,
        &task_queue,
        env::var("ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE")
            .as_deref()
            .ok(),
    )?;
    FlowRun::set_drain_unpatched_0b082ad0_live_attested(drain_unpatched_0b082ad0);
    match drain_decision {
        DrainQueueDecision::Disabled => {}
        DrainQueueDecision::DedicatedQueue => {
            tracing::warn!(
                task_queue = %task_queue,
                "ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED enabled on dedicated drain task queue: replaying markerless histories with live_attested=true for unreleased commit 0b082ad0"
            );
        }
        DrainQueueDecision::ConfirmedDefaultQueue => {
            tracing::warn!(
                task_queue = %task_queue,
                "ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED enabled on default task queue with ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1: replaying markerless histories with live_attested=true; ensure no pre-0b082ad0 (v0.1.0..d47b33c0) workflows are polled by this worker"
            );
        }
    }
    let config = WorkerConfig {
        services,
        temporal_address: setting("TEMPORAL_ADDRESS", "127.0.0.1:7233"),
        namespace: setting("TEMPORAL_NAMESPACE", "default"),
        task_queue,
        bind: setting("ARCHWAY_FLOWS_BRIDGE_BIND", "127.0.0.1:7234").parse()?,
        bridge_secret: setting("ARCHWAY_FLOWS_BRIDGE_SECRET", &internal_secret),
        control_plane_url,
        internal_secret,
        connect_url,
        connect_token,
        connect_resolver,
        ledger_url,
        ledger_token,
        poll_interval_sec: optional_seconds("ARCHWAY_FLOWS_POLL_INTERVAL_SEC")?,
        activity_timeout_sec: optional_seconds("ARCHWAY_FLOWS_ACTIVITY_TIMEOUT_SEC")?,
    };
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let terminate = async {
        #[cfg(unix)]
        term.recv().await;
        #[cfg(not(unix))]
        std::future::pending::<()>().await;
    };
    let mut worker = start_worker_and_bridge(config).await?;
    tracing::info!(addr = %worker.addr, "Flows bridge listening");
    tokio::select! {
        _ = terminate => {},
        _ = tokio::signal::ctrl_c() => {},
        _ = worker.stopped() => {},
    }
    worker.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_count_must_be_between_one_and_sixty_four() {
        flows_worker::init_crypto_provider();
        for count in [1, 64] {
            let services = worker_services(Some(&count.to_string()), None).unwrap();
            assert_eq!(services.worker_threads, Some(count));
        }
        for value in ["0", "65", "invalid"] {
            let Err(error) = worker_services(Some(value), None) else {
                panic!("accepted invalid thread count {value}");
            };
            assert!(error.to_string().contains("ARCHWAY_FLOWS_WORKER_THREADS"));
        }
    }

    #[test]
    fn schema_cache_requires_explicit_opt_in() {
        flows_worker::init_crypto_provider();
        let defaults = worker_services(None, None).unwrap();
        assert_eq!(defaults.worker_threads, None);
        assert_eq!(defaults.connect_schema_cache_ttl, Some(Duration::ZERO));
        let enabled = worker_services(None, Some(30)).unwrap();
        assert_eq!(
            enabled.connect_schema_cache_ttl,
            Some(Duration::from_secs(30))
        );
    }

    #[test]
    fn explicit_bindings_use_named_tokens_without_a_fallback() {
        let entry = r#"{"orgId":"shop","profileSlug":"primary","url":"http://localhost","tokenEnv":"ARCHWAY_CONNECT_TOKEN_SHOP"}"#;
        let lookup = |name: &str| -> Result<String, Error> {
            assert_eq!(name, "ARCHWAY_CONNECT_TOKEN_SHOP");
            Ok("test".into())
        };
        let entries = format!("[{entry}]");
        let resolver = connect_bindings(Some(&entries), false, lookup)
            .unwrap()
            .unwrap();
        assert_eq!(resolver.resolve("shop", "primary").unwrap().bearer, "test");
        assert!(resolver.resolve("other", "primary").is_err());
        for unset in [None, Some(""), Some("   ")] {
            let dynamic_only = connect_bindings(unset, false, lookup).unwrap().unwrap();
            assert!(dynamic_only.resolve("shop", "primary").is_err());
        }
        assert!(connect_bindings(None, true, lookup).unwrap().is_none());
        assert!(connect_bindings(Some(""), true, lookup).unwrap().is_none());
        assert!(
            connect_bindings(Some("  "), true, lookup)
                .unwrap()
                .is_none()
        );
        assert!(connect_bindings(Some(&format!("[{entry},{entry}]")), false, lookup).is_err());
        assert!(connect_bindings(Some("invalid"), true, lookup).is_err());
        assert!(connect_bindings(Some(&entries), false, |_| Err("absent".into())).is_err());
    }

    #[test]
    fn blob_store_requires_durable_dir_outside_explicit_opt_in() {
        let mut services = WorkerServices::default();
        assert!(configure_blob_store(&mut services, None, false, false).is_err());
        assert!(configure_blob_store(&mut services, Some(OsString::new()), true, true).is_err());
        assert!(configure_blob_store(&mut services, None, true, false).is_ok());
        assert!(configure_blob_store(&mut services, None, false, true).is_ok());
        assert!(
            configure_blob_store(
                &mut services,
                Some(OsString::from("/tmp/flows-blobs")),
                false,
                false
            )
            .is_ok()
        );
    }

    #[test]
    fn in_memory_dedupe_requires_single_tenant_dev() {
        flows_worker::init_crypto_provider();
        let mut services = WorkerServices::default();
        assert!(
            configure_dedupe_store(
                &mut services,
                "http://127.0.0.1:3000",
                "secret",
                true,
                false
            )
            .is_err()
        );
        assert!(
            configure_dedupe_store(&mut services, "http://127.0.0.1:3000", "secret", true, true)
                .is_ok()
        );
        assert!(
            configure_dedupe_store(
                &mut services,
                "http://127.0.0.1:3000",
                "secret",
                false,
                false
            )
            .is_ok()
        );
    }

    #[test]
    fn shadow_sink_activates_on_flag_or_url_and_validates_sink_url() {
        flows_worker::init_crypto_provider();
        let mut off = WorkerServices::default();
        configure_shadow_sink(&mut off, None, None).unwrap();
        assert!(off.shadow_sink.is_none());

        let mut by_flag = WorkerServices::default();
        configure_shadow_sink(&mut by_flag, Some("1"), None).unwrap();
        assert!(by_flag.shadow_sink.is_some());

        let mut by_url = WorkerServices::default();
        configure_shadow_sink(&mut by_url, None, Some("http://127.0.0.1:8080/")).unwrap();
        assert_eq!(
            by_url.shadow_sink.as_ref().and_then(|s| s.sink_url()),
            Some("http://127.0.0.1:8080")
        );

        let mut bad = WorkerServices::default();
        assert!(configure_shadow_sink(&mut bad, Some("1"), Some("ftp://bad.test")).is_err());
    }

    #[tokio::test]
    async fn dynamic_profile_resolves_credential_ref_through_bootstrap_broker() {
        use axum::{
            Json, Router,
            http::{HeaderMap, StatusCode},
            routing::{get, post},
        };
        use serde_json::{Value, json};
        use std::sync::Mutex;

        flows_worker::init_crypto_provider();
        let seen: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::default();
        let recorded = seen.clone();
        let app = Router::new()
            .route(
                "/v1/internal/connect-bindings/{org}",
                get(|| async {
                    Json(json!({"bindings": [{
                        "profileSlug": "stripe",
                        "url": "http://localhost:9/mcp",
                        "authKind": "api_key",
                        "credentialRef": "connect:stripe/api_token"
                    }]}))
                }),
            )
            .route(
                "/api/credentials/resolve",
                post(move |headers: HeaderMap, Json(body): Json<Value>| {
                    let recorded = recorded.clone();
                    async move {
                        let header = |name: &str| {
                            headers
                                .get(name)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or_default()
                                .to_owned()
                        };
                        recorded.lock().unwrap().push((
                            header("authorization"),
                            header("x-archway-connect-profile"),
                            body,
                        ));
                        (
                            StatusCode::OK,
                            Json(json!({"value": "stripe-secret", "allowedHosts": ["localhost"]})),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });

        let broker = broker_bootstrap_endpoint("", "", &base, "bootstrap-token").unwrap();
        let resolver = wire_dynamic_bindings(
            ConnectEndpointResolver::multi_tenant(BTreeMap::new()),
            &base,
            "secret",
            true,
            Some(broker),
        );
        let endpoint = resolver
            .resolve_endpoint("org_acme", "stripe")
            .await
            .unwrap();
        assert_eq!(endpoint.bearer, "stripe-secret");
        assert_eq!(endpoint.url, "http://localhost:9/mcp");
        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "Bearer bootstrap-token");
        assert_eq!(calls[0].1, "stripe");
        assert_eq!(calls[0].2["credentialKey"], "api_token");
        assert!(resolver.resolve("org_acme", "stripe").is_err());
    }

    #[test]
    fn broker_bootstrap_prefers_dedicated_pair_and_falls_back_to_connect() {
        assert!(broker_bootstrap_endpoint("", "", "", "").is_none());
        assert!(broker_bootstrap_endpoint("http://b", "", "", "").is_none());
        let dedicated = broker_bootstrap_endpoint("http://b", "bt", "http://c", "ct").unwrap();
        assert_eq!(dedicated.bearer, "bt");
        let fallback = broker_bootstrap_endpoint("", "", "http://c", "ct").unwrap();
        assert_eq!(fallback.url, "http://c");
    }

    #[test]
    fn standalone_approvals_fail_closed_when_ledger_is_configured_and_follow_flags() {
        flows_worker::init_crypto_provider();
        let expected = derive_standalone_approval_secret("my-internal-secret");
        assert_eq!(expected.len(), 64);

        // Configured Action Ledger ALWAYS disables standalone approvals, even in dev with explicit flag.
        for (url, tok) in [
            ("https://ledger.example", "tok"),
            ("https://ledger.example", ""),
            ("", "tok"),
        ] {
            let mut services = WorkerServices::default();
            configure_standalone_approvals(
                &mut services,
                url,
                tok,
                Some("1"),
                true,
                "my-internal-secret",
            )
            .unwrap();
            assert!(
                services.standalone_approval_secret.is_none(),
                "ledger ({url}, {tok}) must force standalone_approval_secret = None"
            );
        }

        // Single-tenant dev enables standalone approvals by default when ledger is unconfigured.
        let mut dev_default = WorkerServices::default();
        configure_standalone_approvals(&mut dev_default, "", "", None, true, "my-internal-secret")
            .unwrap();
        assert_eq!(
            dev_default.standalone_approval_secret.as_deref(),
            Some(expected.as_str())
        );

        // Explicit 0/false/no disables standalone approvals even in single-tenant dev.
        for off in ["0", "false", "no", " FALSE "] {
            let mut services = WorkerServices::default();
            configure_standalone_approvals(
                &mut services,
                "",
                "",
                Some(off),
                true,
                "my-internal-secret",
            )
            .unwrap();
            assert!(services.standalone_approval_secret.is_none(), "{off}");
        }

        // Multi-tenant keeps standalone approvals off by default, and enables on 1/true/yes.
        let mut multi_default = WorkerServices::default();
        configure_standalone_approvals(
            &mut multi_default,
            "",
            "",
            None,
            false,
            "my-internal-secret",
        )
        .unwrap();
        assert!(multi_default.standalone_approval_secret.is_none());

        for on in ["1", "true", "yes", " YES "] {
            let mut services = WorkerServices::default();
            configure_standalone_approvals(
                &mut services,
                "",
                "",
                Some(on),
                false,
                "my-internal-secret",
            )
            .unwrap();
            assert_eq!(
                services.standalone_approval_secret.as_deref(),
                Some(expected.as_str()),
                "{on}"
            );
        }

        // Invalid boolean value fails closed.
        let mut bad = WorkerServices::default();
        assert!(
            configure_standalone_approvals(
                &mut bad,
                "",
                "",
                Some("maybe"),
                false,
                "my-internal-secret",
            )
            .is_err()
        );
    }

    #[test]
    fn temporal_connect_timeout_defaults_to_fifteen_seconds_and_enforces_bounds() {
        assert_eq!(
            temporal_connect_timeout(None).unwrap(),
            Duration::from_secs(15)
        );
        assert_eq!(temporal_connect_timeout(Some(0)).unwrap(), Duration::ZERO);
        assert_eq!(
            temporal_connect_timeout(Some(300)).unwrap(),
            Duration::from_secs(300)
        );
        let err = temporal_connect_timeout(Some(301)).unwrap_err();
        assert!(
            err.to_string()
                .contains("ARCHWAY_FLOWS_TEMPORAL_CONNECT_TIMEOUT_SEC")
        );
    }

    #[test]
    fn drain_unpatched_0b082ad0_live_attested_defaults_false_and_fails_closed() {
        assert!(!parse_drain_unpatched_0b082ad0_live_attested(None).unwrap());
        assert!(!parse_drain_unpatched_0b082ad0_live_attested(Some("")).unwrap());
        assert!(!parse_drain_unpatched_0b082ad0_live_attested(Some("   ")).unwrap());
        for off in ["0", "false", "no", " FALSE "] {
            assert!(
                !parse_drain_unpatched_0b082ad0_live_attested(Some(off)).unwrap(),
                "{off}"
            );
        }
        for on in ["1", "true", "yes", " YES "] {
            assert!(
                parse_drain_unpatched_0b082ad0_live_attested(Some(on)).unwrap(),
                "{on}"
            );
        }
        let err = parse_drain_unpatched_0b082ad0_live_attested(Some("maybe")).unwrap_err();
        assert!(
            err.to_string()
                .contains("ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED")
        );
    }

    #[test]
    fn drain_0b082ad0_task_queue_guard_enforces_isolation_and_explicit_confirmation() {
        // 1. Drain mode OFF -> default "archway-flows" (and empty) queue starts cleanly.
        assert_eq!(
            validate_drain_0b082ad0_task_queue(false, "archway-flows", None).unwrap(),
            DrainQueueDecision::Disabled
        );
        assert_eq!(
            validate_drain_0b082ad0_task_queue(false, "", None).unwrap(),
            DrainQueueDecision::Disabled
        );
        assert_eq!(resolve_task_queue(""), DEFAULT_TEMPORAL_TASK_QUEUE);
        assert_eq!(resolve_task_queue("   "), DEFAULT_TEMPORAL_TASK_QUEUE);
        assert_eq!(
            resolve_task_queue(" archway-flows-drain-0b082ad0 "),
            "archway-flows-drain-0b082ad0"
        );

        // 2. Drain mode ON + default queue (or empty / :v2) without confirmation -> fails closed with actionable error.
        for queue in [
            "",
            "   ",
            "archway-flows",
            " archway-flows ",
            "archway-flows:v2",
        ] {
            for confirm in [None, Some(""), Some("0"), Some("false"), Some("no")] {
                let err = validate_drain_0b082ad0_task_queue(true, queue, confirm).unwrap_err();
                let msg = err.to_string();
                assert!(
                    msg.contains("TEMPORAL_TASK_QUEUE")
                        && msg.contains("ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1"),
                    "expected actionable isolation error for queue={queue:?} confirm={confirm:?}, got: {msg}"
                );
            }
        }

        // Invalid confirmation boolean fails closed.
        let bad_confirm =
            validate_drain_0b082ad0_task_queue(true, "archway-flows", Some("maybe")).unwrap_err();
        assert!(
            bad_confirm
                .to_string()
                .contains("ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE")
        );

        // 3. Drain mode ON + dedicated non-default queue -> accepted without default-queue confirmation.
        assert_eq!(
            validate_drain_0b082ad0_task_queue(true, "archway-flows-drain-0b082ad0", None).unwrap(),
            DrainQueueDecision::DedicatedQueue
        );

        // 4. Drain mode ON + default queue + ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1 -> accepted.
        for confirm in ["1", "true", "yes", " YES "] {
            assert_eq!(
                validate_drain_0b082ad0_task_queue(true, "archway-flows", Some(confirm)).unwrap(),
                DrainQueueDecision::ConfirmedDefaultQueue,
                "confirm={confirm}"
            );
            assert_eq!(
                validate_drain_0b082ad0_task_queue(true, "", Some(confirm)).unwrap(),
                DrainQueueDecision::ConfirmedDefaultQueue,
                "empty queue confirm={confirm}"
            );
        }
    }
}
