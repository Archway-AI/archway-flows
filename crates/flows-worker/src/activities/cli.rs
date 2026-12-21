//! These activities belong exclusively to the tenant's dedicated runner worker.
use std::{
    collections::{HashMap, HashSet, hash_map::Entry},
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use flows_runner_archd::{
    ActionOutcome, ArchdCliRunner, CliError, CliExecutionRequest, CliWarrant, CliWarrantVerifier,
    ExecutionLimits,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use temporalio_common::error::ApplicationFailure;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};

use super::{CompleteAction, Warrant, failure, receipt_matches};
use crate::ledger::{ActionLedgerClient, decode_unverified_claims};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CliRunWarrant {
    pub action_id: String,
    pub warrant_id: String,
    pub org_id: String,
    pub risk: String,
    pub ledger_payload_sha256: String,
    pub cli_payload_sha256: String,
    pub warrant_token: String,
    pub expires_at_unix: u64,
}

impl CliRunWarrant {
    pub fn ledger_warrant(&self) -> Warrant {
        Warrant {
            action_id: self.action_id.clone(),
            warrant_id: self.warrant_id.clone(),
            org_id: self.org_id.clone(),
            token: self.warrant_token.clone(),
            payload_sha256: self.ledger_payload_sha256.clone(),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct CliRunLimits {
    pub timeout_ms: u64,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
}

impl Default for CliRunLimits {
    fn default() -> Self {
        let limits = ExecutionLimits::default();
        Self {
            timeout_ms: limits.timeout_ms,
            max_stdout_bytes: limits.max_stdout_bytes,
            max_stderr_bytes: limits.max_stderr_bytes,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CliRunInput {
    pub queue_name: String,
    pub org_id: String,
    pub binary_id: String,
    pub args: Vec<String>,
    pub warrant: CliRunWarrant,
    #[serde(default)]
    pub limits: CliRunLimits,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CliRunOutput {
    pub run_id: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub action_id: String,
    pub receipt_id: String,
}

struct PendingCliAction {
    ledger_warrant: Warrant,
    // Only Temporal activities register a separate CLI binding and collect a receipt.
    cli_payload_sha256: Option<String>,
    receipt_id: Option<String>,
}

pub struct LedgerCliWarrantVerifier {
    ledger: ActionLedgerClient,
    journaled: HashSet<String>,
    consumed: Mutex<HashSet<String>>,
    pending: Mutex<HashMap<String, PendingCliAction>>,
}

impl LedgerCliWarrantVerifier {
    pub fn new(ledger: ActionLedgerClient) -> Self {
        Self::with_consumed(ledger, HashSet::new())
    }

    pub(crate) fn with_consumed(ledger: ActionLedgerClient, journaled: HashSet<String>) -> Self {
        Self {
            ledger,
            journaled,
            consumed: Mutex::default(),
            pending: Mutex::default(),
        }
    }

    fn register(&self, warrant: &CliRunWarrant) -> Result<(), CliError> {
        let mut pending = self.pending.lock().map_err(|_| CliError::Setup)?;
        let Entry::Vacant(slot) = pending.entry(warrant.action_id.clone()) else {
            return Err(CliError::WarrantRejected);
        };
        slot.insert(PendingCliAction {
            ledger_warrant: warrant.ledger_warrant(),
            cli_payload_sha256: Some(warrant.cli_payload_sha256.clone()),
            receipt_id: None,
        });
        Ok(())
    }

    fn expected(&self, warrant: &CliWarrant) -> Result<Warrant, String> {
        if let Some(action) = self
            .pending
            .lock()
            .map_err(|_| "pending")?
            .get(&warrant.action_id)
        {
            if action.ledger_warrant.org_id != warrant.org_id
                || action.ledger_warrant.token != warrant.warrant_token
                || action
                    .cli_payload_sha256
                    .as_ref()
                    .is_some_and(|d| d != &warrant.payload_sha256)
            {
                return Err("binding".into());
            }
            return Ok(action.ledger_warrant.clone());
        }
        // Standalone archd calls supply only the token and the CLI digest. Claims
        // are expected values only, authenticated by verify_warrant below.
        let claims = decode_unverified_claims(&warrant.warrant_token).map_err(|_| "claims")?;
        if claims.action_id != warrant.action_id || claims.org_id != warrant.org_id {
            return Err("binding".into());
        }
        Ok(Warrant {
            action_id: claims.action_id,
            warrant_id: claims.warrant_id,
            org_id: claims.org_id,
            token: warrant.warrant_token.clone(),
            payload_sha256: claims.payload_sha256,
        })
    }

    // The private runner journal contains a CLI digest, never the ledger warrant.
    async fn reconcile(&self, action_id: &str, org_id: &str, outcome: &str) -> Result<(), String> {
        let detail = self
            .ledger
            .get_action(action_id)
            .await
            .map_err(|_| "lookup")?;
        let action = detail.action;
        if action.id != action_id || action.org_id != org_id {
            return Err("binding".into());
        }
        if action.status != "approved" {
            // The workflow may already have compensated a lost acknowledgement.
            let status = action.status.as_str();
            let verb = format!("action.{status}");
            if matches!(status, "succeeded" | "failed" | "outcome_unknown")
                && detail
                    .receipts
                    .iter()
                    .rev()
                    .find(|receipt| receipt.verb == verb)
                    .is_some_and(|receipt| receipt_matches(&action, receipt))
            {
                return Ok(());
            }
            return Err("unconfirmed".into());
        }
        let token = detail.warrant.ok_or("missing")?;
        let verified = self
            .ledger
            .verify_warrant(&token)
            .await
            .map_err(|_| "verify")?;
        if verified.action_id != action_id
            || verified.org_id.as_deref() != Some(org_id)
            || verified.payload_sha256 != action.payload_sha256
        {
            return Err("binding".into());
        }
        let warrant = Warrant {
            token,
            action_id: action.id,
            org_id: action.org_id,
            payload_sha256: action.payload_sha256,
            warrant_id: verified.warrant_id,
        };
        CompleteAction::new(warrant, outcome, None)
            .seal(&self.ledger, CLI_SEAL_BACKOFF_MS)
            .await
            .map_err(|_| "seal")?;
        Ok(())
    }
}

const CLI_SEAL_BACKOFF_MS: &[u64] = &[50, 150];

#[async_trait]
impl CliWarrantVerifier for LedgerCliWarrantVerifier {
    async fn verify_and_consume(&self, warrant: &CliWarrant) -> Result<(), String> {
        if self.journaled.contains(&warrant.action_id) {
            return Err("replay".into());
        }
        let expected = self.expected(warrant)?;
        let verified = self
            .ledger
            .verify_warrant(&warrant.warrant_token)
            .await
            .map_err(|_| "verify")?;
        if verified.action_id != warrant.action_id
            || verified.org_id.as_ref() != Some(&warrant.org_id)
            || verified.warrant_id != expected.warrant_id
            || verified.payload_sha256 != expected.payload_sha256
        {
            return Err("binding".into());
        }
        let mut pending = self.pending.lock().map_err(|_| "pending")?;
        let entry = pending.entry(warrant.action_id.clone());
        if let Entry::Occupied(slot) = &entry
            && slot.get().ledger_warrant != expected
        {
            return Err("binding".into());
        }
        if !self
            .consumed
            .lock()
            .map_err(|_| "consume")?
            .insert(warrant.action_id.clone())
        {
            return Err("replay".into());
        }
        entry.or_insert(PendingCliAction {
            ledger_warrant: expected,
            cli_payload_sha256: None,
            receipt_id: None,
        });
        Ok(())
    }

    async fn complete_action(
        &self,
        action_id: &str,
        outcome: ActionOutcome,
        metadata: Value,
    ) -> Result<(), String> {
        let outcome = match outcome {
            ActionOutcome::Succeeded => "succeeded",
            ActionOutcome::Failed => "failed",
            ActionOutcome::Unknown => "unknown",
        };
        if self.journaled.contains(action_id) {
            let org_id = metadata["org_id"].as_str().ok_or("binding")?;
            return self.reconcile(action_id, org_id, outcome).await;
        }
        if !self
            .consumed
            .lock()
            .map_err(|_| "consume")?
            .contains(action_id)
        {
            return Err("unverified".into());
        }
        let warrant = self
            .pending
            .lock()
            .map_err(|_| "pending")?
            .get(action_id)
            .ok_or("missing")?
            .ledger_warrant
            .clone();
        let sealed = CompleteAction::new(warrant, outcome, None)
            .seal(&self.ledger, CLI_SEAL_BACKOFF_MS)
            .await
            .map_err(|_| "seal")?;
        let mut pending = self.pending.lock().map_err(|_| "pending")?;
        let action = pending.get_mut(action_id).ok_or("missing")?;
        if action.cli_payload_sha256.is_some() {
            action.receipt_id = Some(sealed.receipt_id);
        } else {
            pending.remove(action_id);
        }
        Ok(())
    }
}

pub struct CliRunnerActivities {
    runner: ArchdCliRunner,
    verifier: Arc<LedgerCliWarrantVerifier>,
}

impl CliRunnerActivities {
    pub fn new(runner: ArchdCliRunner, verifier: Arc<LedgerCliWarrantVerifier>) -> Self {
        Self { runner, verifier }
    }

    async fn execute(&self, input: CliRunInput) -> Result<CliRunOutput, ActivityError> {
        let mut warrant = input.warrant;
        if warrant.org_id != input.org_id {
            return Err(failure("CLI_TENANT_MISMATCH", true));
        }
        warrant.warrant_token = self
            .verifier
            .ledger
            .resolve_warrant(&input.org_id, &warrant.action_id, &warrant.warrant_token)
            .await
            .map_err(|_| failure("CLI_WARRANT_REJECTED", true))?;
        self.verifier
            .register(&warrant)
            .map_err(|err| failure(err.code(), true))?;
        let action_id = warrant.action_id;
        let result = self
            .runner
            .execute(CliExecutionRequest {
                queue_name: input.queue_name,
                org_id: input.org_id,
                binary_id: input.binary_id,
                args: input.args,
                warrant: Some(CliWarrant {
                    action_id: action_id.clone(),
                    org_id: warrant.org_id,
                    risk: warrant.risk,
                    payload_sha256: warrant.cli_payload_sha256,
                    warrant_token: warrant.warrant_token,
                    expires_at_unix: warrant.expires_at_unix,
                }),
                limits: ExecutionLimits {
                    timeout_ms: input.limits.timeout_ms,
                    max_stdout_bytes: input.limits.max_stdout_bytes,
                    max_stderr_bytes: input.limits.max_stderr_bytes,
                },
            })
            .await;
        let receipt = self
            .verifier
            .pending
            .lock()
            .map_err(|_| failure(CliError::Completion.code(), true))?
            .remove(&action_id)
            .and_then(|action| action.receipt_id);
        match (result, receipt) {
            (Ok(output), Some(receipt_id)) => Ok(CliRunOutput {
                run_id: output.run_id,
                exit_code: output.exit_code,
                stdout: output.stdout,
                stderr: output.stderr,
                stdout_truncated: output.stdout_truncated,
                stderr_truncated: output.stderr_truncated,
                action_id,
                receipt_id,
            }),
            (Err(err), Some(receipt_id)) => Err(ApplicationFailure::builder(err.code())
                .type_name(err.code().to_owned())
                .non_retryable(true)
                .details(receipt_id)
                .build()
                .into()),
            (Err(err), None) => Err(failure(err.code(), true)),
            (Ok(_), None) => Err(failure(CliError::Completion.code(), true)),
        }
    }
}

#[activities]
impl CliRunnerActivities {
    #[activity(name = "cli.run")]
    pub async fn cli_run(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: CliRunInput,
    ) -> Result<CliRunOutput, ActivityError> {
        // Keep receipt collection and context cleanup alive alongside archd's
        // detached execution if Temporal cancels the activity.
        tokio::spawn(async move { self.execute(input).await })
            .await
            .map_err(|_| failure(CliError::Setup.code(), true))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{activities::tests::MockLedger, ledger::conformance_vectors};
    use flows_runner_archd::{
        BinaryAllowlist, JournalEntry, JournalState, NoopCredentialProvider, RunJournal,
        RunnerConfig, RunnerQueueConfig,
    };
    use reqwest::StatusCode;

    #[tokio::test]
    async fn cli_seals_retry_transient_errors_and_keep_unconfirmed_runs_in_the_journal() {
        let vectors = conformance_vectors();
        let token = vectors["warrants"]["valid"]["expectedToken"]
            .as_str()
            .unwrap();
        let claims = decode_unverified_claims(token).unwrap();
        let warrant = CliWarrant {
            action_id: claims.action_id,
            org_id: claims.org_id,
            risk: "high".into(),
            payload_sha256: "a".repeat(64),
            warrant_token: token.to_owned(),
            expires_at_unix: u64::MAX,
        };
        for (statuses, sealed) in [
            (
                vec![
                    StatusCode::SERVICE_UNAVAILABLE,
                    StatusCode::TOO_MANY_REQUESTS,
                    StatusCode::CONFLICT,
                ],
                true,
            ),
            (vec![StatusCode::SERVICE_UNAVAILABLE; 3], false),
            (vec![StatusCode::FORBIDDEN], false),
        ] {
            let server = MockLedger::start(&warrant.org_id, &statuses, "succeeded").await;
            let verifier = Arc::new(LedgerCliWarrantVerifier::new(server.client.clone()));
            verifier.verify_and_consume(&warrant).await.unwrap();
            let dir = tempfile::tempdir().unwrap();
            let journal = RunJournal::new(dir.path().join("runner.jsonl"));
            journal
                .append(&JournalEntry {
                    run_id: "run".into(),
                    action_id: warrant.action_id.clone(),
                    org_id: warrant.org_id.clone(),
                    binary_id: "echo".into(),
                    payload_sha256: warrant.payload_sha256.clone(),
                    state: JournalState::Succeeded,
                    exit_code: Some(0),
                    started_at_unix: 1,
                    finished_at_unix: Some(2),
                })
                .unwrap();
            let queue = RunnerQueueConfig::new("flows-runner-test", &warrant.org_id).unwrap();
            let runner = ArchdCliRunner::new(
                RunnerConfig::new(queue, BinaryAllowlist::new()),
                journal.clone(),
                verifier,
                Arc::new(NoopCredentialProvider),
            );
            let result = runner.recover_and_reconcile_interrupted_runs().await;
            {
                let attempts = server.completions.lock().unwrap();
                assert_eq!(attempts.len(), statuses.len());
                assert!(
                    attempts
                        .iter()
                        .all(|body| body["outcome"] == "succeeded" && body["warrant"] == token)
                );
            }
            if sealed {
                assert_eq!(result.unwrap().len(), 1);
            } else {
                assert!(matches!(result, Err(CliError::Completion)));
                let pending = runner.recover_interrupted_runs().await.unwrap();
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0].state, JournalState::Succeeded);
                runner
                    .recover_and_reconcile_interrupted_runs()
                    .await
                    .unwrap();
            }
            assert!(runner.recover_interrupted_runs().await.unwrap().is_empty());
            assert_eq!(
                journal.read_entries().unwrap().last().unwrap().state,
                JournalState::Sealed
            );
        }
    }

    #[tokio::test]
    async fn only_one_verifier_wins_and_the_ledger_digest_is_used_for_sealing() {
        let vectors = conformance_vectors();
        let valid = &vectors["warrants"]["valid"];
        let token = valid["expectedToken"].as_str().unwrap().to_owned();
        let claims = decode_unverified_claims(&token).unwrap();
        let receipt = &vectors["receiptChains"]["valid"]["receipts"][2];
        let server = MockLedger::start(&claims.org_id, &[], "succeeded").await;
        let ledger = server.client.clone();
        let verifier = LedgerCliWarrantVerifier::new(ledger.clone());
        let activity = CliRunWarrant {
            action_id: claims.action_id,
            warrant_id: claims.warrant_id,
            org_id: claims.org_id,
            risk: "high".into(),
            ledger_payload_sha256: claims.payload_sha256,
            cli_payload_sha256: "a".repeat(64),
            warrant_token: token,
            expires_at_unix: u64::MAX,
        };
        let warrant = CliWarrant {
            action_id: activity.action_id.clone(),
            org_id: activity.org_id.clone(),
            risk: activity.risk.clone(),
            payload_sha256: activity.cli_payload_sha256.clone(),
            warrant_token: activity.warrant_token.clone(),
            expires_at_unix: activity.expires_at_unix,
        };
        verifier.register(&activity).unwrap();
        assert!(verifier.register(&activity).is_err());
        let (first, second) = tokio::join!(
            verifier.verify_and_consume(&warrant),
            verifier.verify_and_consume(&warrant)
        );
        assert_ne!(first.is_ok(), second.is_ok());
        verifier
            .complete_action(&warrant.action_id, ActionOutcome::Succeeded, Value::Null)
            .await
            .unwrap();
        assert_eq!(
            verifier.pending.lock().unwrap()[&warrant.action_id]
                .receipt_id
                .as_deref(),
            receipt["id"].as_str()
        );

        let mismatch = LedgerCliWarrantVerifier::new(ledger.clone());
        mismatch
            .register(&CliRunWarrant {
                ledger_payload_sha256: "b".repeat(64),
                ..activity
            })
            .unwrap();
        assert!(mismatch.verify_and_consume(&warrant).await.is_err());
        let restarted = LedgerCliWarrantVerifier::with_consumed(
            ledger,
            HashSet::from([warrant.action_id.clone()]),
        );
        assert!(restarted.verify_and_consume(&warrant).await.is_err());
    }
}
