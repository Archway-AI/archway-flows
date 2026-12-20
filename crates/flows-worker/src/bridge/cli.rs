use std::{collections::HashSet, sync::Arc, thread};

use flows_runner_archd::{
    ArchdCliRunner, CliError, RunJournal, RunnerConfig, RunnerQueueConfig, ScopedCredentialProvider,
};
use temporalio_client::{Client, ClientOptions, ConnectionOptions, Url};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::{sync::oneshot, task::LocalSet};

use super::{Error, join};
pub use crate::activities::CliRunnerActivities;
use crate::{activities::LedgerCliWarrantVerifier, ledger::ActionLedgerClient};

pub fn register_cli_runner_worker(
    queue: &RunnerQueueConfig,
    activities: CliRunnerActivities,
) -> WorkerOptions {
    WorkerOptions::new(queue.queue_name())
        .register_activities(activities)
        .build()
}

pub struct CliRunnerWorkerConfig {
    pub temporal_address: String,
    pub namespace: String,
    pub runner_config: RunnerConfig,
    pub journal: RunJournal,
    pub ledger_url: String,
    pub ledger_token: String,
    pub credentials: Arc<dyn ScopedCredentialProvider>,
}

pub struct CliRunnerWorkerHandle {
    stop: oneshot::Sender<()>,
    thread: thread::JoinHandle<Result<(), Error>>,
}

impl CliRunnerWorkerHandle {
    pub async fn shutdown(self) -> Result<(), Error> {
        let _ = self.stop.send(());
        join(self.thread).await
    }
}

pub async fn start_cli_runner_worker(
    config: CliRunnerWorkerConfig,
) -> Result<CliRunnerWorkerHandle, Error> {
    crate::init_crypto_provider();
    if config.ledger_token.trim().is_empty() || config.ledger_url.trim().is_empty() {
        return Err("missing CLI worker ledger settings".into());
    }
    let (ready, started) = oneshot::channel();
    let (stop, shutdown) = oneshot::channel();
    let thread = thread::Builder::new()
        .name(config.runner_config.queue.queue_name().into())
        .spawn(move || {
            // An interrupted process may already have performed the write. Never
            // run a journaled action again, even before ledger reconciliation.
            let mut consumed = HashSet::new();
            for entry in config.journal.read_entries()? {
                if entry.org_id != config.runner_config.queue.org_id() {
                    return Err(CliError::TenantMismatch.into());
                }
                consumed.insert(entry.action_id);
            }
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?;
            LocalSet::new().block_on(&runtime, run(config, consumed, ready, shutdown))
        })?;
    match started.await {
        Ok(()) => Ok(CliRunnerWorkerHandle { stop, thread }),
        Err(_) => {
            join(thread).await?;
            Err("CLI runner stopped during startup".into())
        }
    }
}

async fn run(
    config: CliRunnerWorkerConfig,
    consumed: HashSet<String>,
    ready: oneshot::Sender<()>,
    shutdown: oneshot::Receiver<()>,
) -> Result<(), Error> {
    let ledger = ActionLedgerClient::new(&config.ledger_url, &config.ledger_token)?;
    let verifier = Arc::new(LedgerCliWarrantVerifier::with_consumed(ledger, consumed));
    let queue = config.runner_config.queue.clone();
    let runner = ArchdCliRunner::new(
        config.runner_config,
        config.journal,
        verifier.clone(),
        config.credentials,
    );
    runner.recover_and_reconcile_interrupted_runs().await?;
    let options = register_cli_runner_worker(&queue, CliRunnerActivities::new(runner, verifier));
    let address = if config.temporal_address.contains("://") {
        config.temporal_address
    } else {
        format!("http://{}", config.temporal_address)
    };
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let client = Client::connect(
        ConnectionOptions::new(Url::parse(&address)?).build(),
        ClientOptions::new(config.namespace).build(),
    )
    .await?;
    let mut worker = Worker::new(&runtime, client, options)?;
    let drain = worker.shutdown_handle();
    let work = worker.run();
    tokio::pin!(work);
    let _ = ready.send(());
    tokio::select! {
        _ = shutdown => {
            drain();
            work.await?;
            Ok(())
        }
        exit = &mut work => {
            exit?;
            Err("CLI runner exited unexpectedly".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flows_runner_archd::{BinaryAllowlist, JournalEntry, JournalState, NoopCredentialProvider};

    #[tokio::test]
    async fn a_foreign_journal_stops_startup_before_polling() {
        let dir = tempfile::tempdir().unwrap();
        let journal = RunJournal::new(dir.path().join("runner.jsonl"));
        journal
            .append(&JournalEntry {
                run_id: "run".into(),
                action_id: "action".into(),
                org_id: "other".into(),
                binary_id: "echo".into(),
                payload_sha256: "a".repeat(64),
                state: JournalState::Started,
                exit_code: None,
                started_at_unix: 1,
                finished_at_unix: None,
            })
            .unwrap();
        let queue = RunnerQueueConfig::new("flows-runner-demo", "demo").unwrap();
        let result = start_cli_runner_worker(CliRunnerWorkerConfig {
            temporal_address: "invalid://".into(),
            namespace: "default".into(),
            runner_config: RunnerConfig::new(queue, BinaryAllowlist::new()),
            journal,
            ledger_url: "http://localhost".into(),
            ledger_token: "test".into(),
            credentials: Arc::new(NoopCredentialProvider),
        })
        .await;
        assert!(
            matches!(result, Err(e) if matches!(e.downcast_ref::<CliError>(), Some(CliError::TenantMismatch)))
        );
    }
}
