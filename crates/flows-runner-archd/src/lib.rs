//! A runner owns exactly one queue, tenant, and private journal. Configure
//! trusted, administrator-owned binary paths and recover before serving work.
mod allowlist;
mod error;
pub mod journal;
mod process;
pub mod sandbox;
mod scrubber;

pub use allowlist::{AllowedBinary, BinaryAllowlist};
pub use error::CliError;
pub use journal::{InterruptedRun, JournalEntry, JournalState, RunJournal};
pub use sandbox::{IsolationPolicy, IsolationReport, probe_linux_isolation};

use allowlist::CheckedBinary;
use async_trait::async_trait;
use flows_kernel::{canonical::canonical_digest, validate::secrets::contains_secret};
use journal::Record;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub const MAX_TIMEOUT_MS: u64 = 60_000;
pub const MAX_OUTPUT_BYTES: usize = 262_144;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerQueueConfig {
    queue_name: String,
    org_id: String,
}

impl RunnerQueueConfig {
    pub fn new(queue_name: impl Into<String>, org_id: impl Into<String>) -> Result<Self, CliError> {
        let queue_name = queue_name.into();
        let org_id = org_id.into();
        if queue_name.len() > 128
            || !queue_name
                .strip_prefix("flows-runner-")
                .is_some_and(|suffix| {
                    !suffix.is_empty()
                        && suffix
                            .bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                })
        {
            return Err(CliError::InvalidQueue);
        }
        if !(1..=128).contains(&org_id.len())
            || !org_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(CliError::InvalidOrg);
        }
        Ok(Self { queue_name, org_id })
    }

    pub fn queue_name(&self) -> &str {
        &self.queue_name
    }
    pub fn org_id(&self) -> &str {
        &self.org_id
    }

    fn check(&self, req: &CliExecutionRequest) -> Result<(), CliError> {
        let binding = Self::new(&req.queue_name, &req.org_id)?;
        if binding.queue_name != self.queue_name {
            return Err(CliError::QueueMismatch);
        }
        if binding.org_id != self.org_id {
            return Err(CliError::TenantMismatch);
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CliWarrant {
    pub action_id: String,
    pub org_id: String,
    pub risk: String,
    pub payload_sha256: String,
    pub warrant_token: String,
    pub expires_at_unix: u64,
}

impl fmt::Debug for CliWarrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CliWarrant")
            .field("warrant_token", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

pub fn cli_payload_sha256(
    org_id: &str,
    queue_name: &str,
    binary_id: &str,
    args: &[String],
) -> Result<String, CliError> {
    canonical_digest(
        "archway.flows.cli_action.v1",
        &json!({
            "args": args, "binary_id": binary_id, "org_id": org_id, "queue_name": queue_name
        }),
    )
    .map_err(|_| CliError::InvalidArgument)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionOutcome {
    Succeeded,
    Failed,
    Unknown,
}

#[async_trait]
pub trait CliWarrantVerifier: Send + Sync {
    /// Authenticate the entire binding and atomically consume the single-use warrant.
    async fn verify_and_consume(&self, warrant: &CliWarrant) -> Result<(), String>;
    async fn complete_action(
        &self,
        action_id: &str,
        outcome: ActionOutcome,
        receipt_metadata: Value,
    ) -> Result<(), String>;
}

pub type Environment = BTreeMap<String, String>;

#[async_trait]
pub trait ScopedCredentialProvider: Send + Sync {
    async fn credentials_for(
        &self,
        org_id: &str,
        binary_id: &str,
        action_id: &str,
    ) -> Result<Environment, String>;
}

pub struct NoopCredentialProvider;

#[async_trait]
impl ScopedCredentialProvider for NoopCredentialProvider {
    async fn credentials_for(&self, _: &str, _: &str, _: &str) -> Result<Environment, String> {
        Ok(Environment::new())
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ExecutionLimits {
    pub timeout_ms: u64,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
}

impl Default for ExecutionLimits {
    fn default() -> Self {
        Self {
            timeout_ms: 10_000,
            max_stdout_bytes: 65_536,
            max_stderr_bytes: 65_536,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CliExecutionRequest {
    pub queue_name: String,
    pub org_id: String,
    pub binary_id: String,
    pub args: Vec<String>,
    pub warrant: Option<CliWarrant>,
    #[serde(default)]
    pub limits: ExecutionLimits,
}

impl CliExecutionRequest {
    pub fn new(
        queue: &RunnerQueueConfig,
        binary_id: impl Into<String>,
        args: Vec<String>,
        warrant: CliWarrant,
    ) -> Self {
        Self {
            queue_name: queue.queue_name.clone(),
            org_id: queue.org_id.clone(),
            binary_id: binary_id.into(),
            args,
            warrant: Some(warrant),
            limits: ExecutionLimits::default(),
        }
    }

    fn check_warrant(&self) -> Result<&CliWarrant, CliError> {
        let w = self.warrant.as_ref().ok_or(CliError::MissingWarrant)?;
        if w.action_id.trim().is_empty() || w.warrant_token.trim().is_empty() {
            return Err(CliError::MissingWarrant);
        }
        if w.risk != "high" {
            return Err(CliError::HighRiskRequired);
        }
        if w.org_id != self.org_id {
            return Err(CliError::TenantMismatch);
        }
        let digest =
            cli_payload_sha256(&self.org_id, &self.queue_name, &self.binary_id, &self.args)?;
        if !bool::from(w.payload_sha256.as_bytes().ct_eq(digest.as_bytes())) {
            return Err(CliError::WarrantPayloadMismatch);
        }
        if w.expires_at_unix <= now_unix()?
            || [
                &w.action_id,
                &self.binary_id,
                &self.org_id,
                &self.queue_name,
            ]
            .iter()
            .any(|id| contains_secret(id) || id.contains(&w.warrant_token))
        {
            return Err(CliError::WarrantRejected);
        }
        Ok(w)
    }
}

#[derive(Debug)]
pub struct CliExecutionResult {
    pub run_id: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

pub struct RunnerConfig {
    pub queue: RunnerQueueConfig,
    pub isolation_policy: IsolationPolicy,
    pub allowlist: BinaryAllowlist,
    pub path: String,
    pub static_env: Environment,
}

impl RunnerConfig {
    pub fn new(queue: RunnerQueueConfig, allowlist: BinaryAllowlist) -> Self {
        Self {
            queue,
            allowlist,
            isolation_policy: IsolationPolicy::default(),
            path: String::new(),
            static_env: Environment::new(),
        }
    }
}

#[derive(Clone)]
pub struct ArchdCliRunner {
    config: Arc<RunnerConfig>,
    journal: RunJournal,
    verifier: Arc<dyn CliWarrantVerifier>,
    credentials: Arc<dyn ScopedCredentialProvider>,
}

impl ArchdCliRunner {
    pub fn new(
        config: RunnerConfig,
        journal: RunJournal,
        verifier: Arc<dyn CliWarrantVerifier>,
        credentials: Arc<dyn ScopedCredentialProvider>,
    ) -> Self {
        Self {
            config: Arc::new(config),
            journal,
            verifier,
            credentials,
        }
    }

    pub async fn execute(&self, req: CliExecutionRequest) -> Result<CliExecutionResult, CliError> {
        let runner = self.clone();
        // A cancelled request must not abandon an already consumed action.
        tokio::spawn(async move { runner.run(req).await })
            .await
            .map_err(|_| CliError::Setup)?
    }

    async fn run(&self, req: CliExecutionRequest) -> Result<CliExecutionResult, CliError> {
        let _execution = self.journal.gate.read().await;
        let config = &self.config;
        for allowed in config.allowlist.values() {
            allowed.validate_config(config.isolation_policy)?;
        }
        if config.isolation_policy == IsolationPolicy::RequireLinuxSandbox {
            tokio::task::spawn_blocking(probe_linux_isolation)
                .await
                .map_err(|_| CliError::Setup)??;
        }
        config.queue.check(&req)?;
        let limits = req.limits;
        if !(1..=MAX_TIMEOUT_MS).contains(&limits.timeout_ms)
            || limits.max_stdout_bytes > MAX_OUTPUT_BYTES
            || limits.max_stderr_bytes > MAX_OUTPUT_BYTES
        {
            return Err(CliError::InvalidLimits);
        }
        if req.args.len() > 128 || req.args.iter().map(String::len).sum::<usize>() > 262_144 {
            return Err(CliError::InvalidArgument);
        }
        let warrant = req.check_warrant()?;
        process::validate_env(&config.static_env, true)?;
        if config.path.contains('\0') || contains_secret(&config.path) {
            return Err(CliError::InvalidEnvironment);
        }
        let allowed = config
            .allowlist
            .get(&req.binary_id)
            .ok_or(CliError::BinaryNotAllowed)?
            .clone();
        let args = req.args.clone();
        let binary = tokio::task::spawn_blocking(move || allowed.check(&args))
            .await
            .map_err(|_| CliError::Setup)??;
        let entry = JournalEntry {
            run_id: Uuid::new_v4().to_string(),
            action_id: warrant.action_id.clone(),
            org_id: req.org_id.clone(),
            binary_id: req.binary_id.clone(),
            payload_sha256: warrant.payload_sha256.clone(),
            state: JournalState::Started,
            exit_code: None,
            started_at_unix: now_unix()?,
            finished_at_unix: None,
        };
        if entry.started_at_unix >= warrant.expires_at_unix {
            return Err(CliError::WarrantRejected);
        }
        self.verifier
            .verify_and_consume(warrant)
            .await
            .map_err(|_| CliError::WarrantRejected)?;

        // execute() already runs run() inside a detached tokio::spawn, so dropping
        // execute() never drops _execution or abandons a consumed warrant. This inner
        // task catches panics while _execution stays held through fallback sealing.
        let runner = self.clone();
        let record = Record::from(entry);
        let execution = record.clone();
        let completed = Arc::new(AtomicBool::new(false));
        let completed_flag = Arc::clone(&completed);
        match tokio::spawn(async move {
            runner
                .run_consumed(req, binary, execution, completed_flag)
                .await
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                if !completed.load(Ordering::SeqCst) {
                    self.finish(record, &Err(CliError::Wait), &completed)
                        .await?;
                }
                Err(CliError::Setup)
            }
        }
    }

    async fn run_consumed(
        &self,
        req: CliExecutionRequest,
        binary: CheckedBinary,
        record: Record,
        completed: Arc<AtomicBool>,
    ) -> Result<CliExecutionResult, CliError> {
        let result = match self.append(&record).await {
            Ok(()) => {
                process::execute(
                    &self.config,
                    self.credentials.as_ref(),
                    &req,
                    req.warrant.as_ref().expect("verified warrant"),
                    &record.entry.run_id,
                    binary,
                )
                .await
            }
            Err(_) => Err(CliError::Journal),
        };
        self.finish(record, &result, &completed).await?;
        result
    }

    async fn finish(
        &self,
        mut record: Record,
        result: &Result<CliExecutionResult, CliError>,
        completed: &AtomicBool,
    ) -> Result<(), CliError> {
        record.entry.state = match result {
            Ok(output) => {
                record.entry.exit_code = output.exit_code;
                record.stdout_truncated = output.stdout_truncated;
                record.stderr_truncated = output.stderr_truncated;
                if output.exit_code == Some(0) {
                    JournalState::Succeeded
                } else {
                    JournalState::Failed
                }
            }
            Err(CliError::TimedOut {
                stdout_truncated,
                stderr_truncated,
                ..
            }) => {
                record.stdout_truncated = *stdout_truncated;
                record.stderr_truncated = *stderr_truncated;
                JournalState::TimedOut
            }
            Err(CliError::Wait) => JournalState::Unknown,
            Err(_) => JournalState::Failed,
        };
        record.entry.finished_at_unix = Some(now_unix().unwrap_or(record.entry.started_at_unix));
        // Even when the local journal fails, attempt to complete the consumed action.
        let terminal = self.append(&record).await;
        self.complete_with_flag(record, Some(completed)).await?;
        terminal
    }

    async fn append(&self, record: &Record) -> Result<(), CliError> {
        let journal = self.journal.clone();
        let record = record.clone();
        tokio::task::spawn_blocking(move || journal.append_record(&record))
            .await
            .map_err(|_| CliError::Journal)?
    }

    async fn complete(&self, record: Record) -> Result<(), CliError> {
        self.complete_with_flag(record, None).await
    }

    async fn complete_with_flag(
        &self,
        mut record: Record,
        completed: Option<&AtomicBool>,
    ) -> Result<(), CliError> {
        let entry = &record.entry;
        let outcome = match entry.state {
            JournalState::Succeeded => ActionOutcome::Succeeded,
            JournalState::Failed => ActionOutcome::Failed,
            JournalState::TimedOut | JournalState::Unknown => ActionOutcome::Unknown,
            JournalState::Started | JournalState::Sealed => return Err(CliError::Journal),
        };
        self.verifier.complete_action(&entry.action_id, outcome, json!({
            "run_id": entry.run_id, "org_id": entry.org_id, "queue_name": self.config.queue.queue_name,
            "binary_id": entry.binary_id, "payload_sha256": entry.payload_sha256, "exit_code": entry.exit_code,
            "timed_out": entry.state == JournalState::TimedOut, "stdout_truncated": record.stdout_truncated,
            "stderr_truncated": record.stderr_truncated, "isolation_policy": self.config.isolation_policy
        })).await.map_err(|_| CliError::Completion)?;
        if let Some(flag) = completed {
            flag.store(true, Ordering::SeqCst);
        }
        record.entry.state = JournalState::Sealed;
        self.append(&record).await
    }

    /// Report pending runs without acknowledging them on the ledger.
    pub async fn recover_interrupted_runs(&self) -> Result<Vec<InterruptedRun>, CliError> {
        self.recover(false).await
    }

    /// Retry each pending completion, even if a previous one was rejected.
    pub async fn recover_and_reconcile_interrupted_runs(
        &self,
    ) -> Result<Vec<InterruptedRun>, CliError> {
        self.recover(true).await
    }

    async fn recover(&self, reconcile: bool) -> Result<Vec<InterruptedRun>, CliError> {
        let runner = self.clone();
        // Do not release the gate on caller cancellation while a blocking scan
        // or an acknowledged completion is still writing to the journal.
        tokio::spawn(async move {
            let _recovery = runner.journal.gate.write().await;
            let journal = runner.journal.clone();
            let org_id = runner.config.queue.org_id.clone();
            let (now, records) =
                tokio::task::spawn_blocking(move || journal.recover(Some(&org_id)))
                    .await
                    .map_err(|_| CliError::Journal)??;
            let mut runs = Vec::with_capacity(records.len());
            let mut status = Ok(());
            for record in records {
                runs.push(InterruptedRun::new(record.entry.clone(), now));
                if reconcile && let Err(err) = runner.complete(record).await {
                    status = Err(err);
                }
            }
            status.map(|_| runs)
        })
        .await
        .map_err(|_| CliError::Journal)?
    }
}

fn now_unix() -> Result<u64, CliError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| CliError::Setup)
}
