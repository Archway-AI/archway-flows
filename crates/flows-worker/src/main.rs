use std::env;

use flows_worker::bridge::{WorkerConfig, start_worker_and_bridge};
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

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    flows_worker::init_crypto_provider();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    let internal_secret = required("ARCHWAY_FLOWS_INTERNAL_SECRET")?;
    let config = WorkerConfig {
        temporal_address: setting("TEMPORAL_ADDRESS", "127.0.0.1:7233"),
        namespace: setting("TEMPORAL_NAMESPACE", "default"),
        task_queue: setting("TEMPORAL_TASK_QUEUE", "archway-flows"),
        bind: setting("ARCHWAY_FLOWS_BRIDGE_BIND", "127.0.0.1:7234").parse()?,
        bridge_secret: setting("ARCHWAY_FLOWS_BRIDGE_SECRET", &internal_secret),
        control_plane_url: setting("ARCHWAY_FLOWS_API_URL", "http://127.0.0.1:3000"),
        internal_secret,
        connect_url: required("ARCHWAY_CONNECT_URL")?,
        connect_token: required("ARCHWAY_CONNECT_TOKEN")?,
        ledger_url: required("ACTION_LEDGER_URL")?,
        ledger_token: required("ACTION_LEDGER_API_KEY")?,
        poll_interval_sec: env::var("ARCHWAY_FLOWS_POLL_INTERVAL_SEC")
            .ok()
            .map(|s| s.parse())
            .transpose()?,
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
