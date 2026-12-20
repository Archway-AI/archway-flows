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

use async_trait::async_trait;
use flows_kernel::{canonical::canonical_digest, validate::secrets::contains_secret};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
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
        let config = &self.config;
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
        let mut entry = JournalEntry {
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

        // All errors from here, including inability to persist the start, must seal.
        let start = self.append(&entry).await;
        let result = match start {
            Ok(()) => {
                process::execute(
                    config,
                    self.credentials.as_ref(),
                    &req,
                    warrant,
                    &entry.run_id,
                    binary,
                )
                .await
            }
            Err(_) => Err(CliError::Journal),
        };
        let (state, stdout_truncated, stderr_truncated) = match &result {
            Ok(output) => {
                entry.exit_code = output.exit_code;
                let state = if output.exit_code == Some(0) {
                    JournalState::Succeeded
                } else {
                    JournalState::Failed
                };
                (state, output.stdout_truncated, output.stderr_truncated)
            }
            Err(CliError::TimedOut {
                stdout_truncated,
                stderr_truncated,
                ..
            }) => (JournalState::TimedOut, *stdout_truncated, *stderr_truncated),
            Err(CliError::Wait) => (JournalState::Unknown, true, true),
            Err(_) => (JournalState::Failed, false, false),
        };
        entry.state = state;
        entry.finished_at_unix = Some(now_unix().unwrap_or(entry.started_at_unix));
        let terminal = if start.is_ok() {
            self.append(&entry).await
        } else {
            start
        };
        self.complete(&entry, stdout_truncated, stderr_truncated)
            .await?;
        terminal?;
        result
    }

    async fn append(&self, entry: &JournalEntry) -> Result<(), CliError> {
        let journal = self.journal.clone();
        let entry = entry.clone();
        tokio::task::spawn_blocking(move || journal.append(&entry))
            .await
            .map_err(|_| CliError::Journal)?
    }

    async fn complete(
        &self,
        entry: &JournalEntry,
        stdout_truncated: bool,
        stderr_truncated: bool,
    ) -> Result<(), CliError> {
        let outcome = match entry.state {
            JournalState::Succeeded => ActionOutcome::Succeeded,
            JournalState::Failed => ActionOutcome::Failed,
            _ => ActionOutcome::Unknown,
        };
        self.verifier.complete_action(&entry.action_id, outcome, json!({
            "run_id": entry.run_id, "org_id": entry.org_id, "queue_name": self.config.queue.queue_name,
            "binary_id": entry.binary_id, "payload_sha256": entry.payload_sha256, "exit_code": entry.exit_code,
            "timed_out": entry.state == JournalState::TimedOut, "stdout_truncated": stdout_truncated,
            "stderr_truncated": stderr_truncated, "isolation_policy": self.config.isolation_policy
        })).await.map_err(|_| CliError::Completion)
    }

    /// Run once at startup with no active writers. Attempt every completion
    /// even if the ledger rejects one of the recovered actions.
    pub async fn recover_and_reconcile_interrupted_runs(
        &self,
    ) -> Result<Vec<InterruptedRun>, CliError> {
        let journal = self.journal.clone();
        let org_id = self.config.queue.org_id.clone();
        let runs = tokio::task::spawn_blocking(move || journal.recover(Some(&org_id)))
            .await
            .map_err(|_| CliError::Journal)??;
        let mut status = Ok(());
        for run in &runs {
            let entry = JournalEntry {
                run_id: run.run_id.clone(),
                action_id: run.action_id.clone(),
                org_id: run.org_id.clone(),
                binary_id: run.binary_id.clone(),
                payload_sha256: run.payload_sha256.clone(),
                state: JournalState::Unknown,
                exit_code: None,
                started_at_unix: run.started_at_unix,
                finished_at_unix: Some(run.recovered_at_unix),
            };
            if let Err(err) = self.complete(&entry, false, false).await {
                status = Err(err);
            }
        }
        status.map(|_| runs)
    }
}

fn now_unix() -> Result<u64, CliError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| CliError::Setup)
}
