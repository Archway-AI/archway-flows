#![cfg(unix)]

use async_trait::async_trait;
use flows_kernel::validate::secrets::contains_secret;
use flows_runner_archd::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::TempDir;

const ORG: &str = "Org_7";
const QUEUE: &str = "flows-runner-tenant-7";
const TOKEN: &str = "private-warrant-token";
const CREDENTIAL: &str = "scoped-test-value-abcdef";
const VENDOR: &str = "sk_live_1234567890abcdef123456";

#[derive(Default)]
struct Ledger {
    unavailable: AtomicBool,
    panic_on_completion: AtomicBool,
    attempts: Mutex<Vec<String>>,
    used: Mutex<HashSet<String>>,
    receipts: Mutex<Vec<(String, ActionOutcome, Value)>>,
}

#[async_trait]
impl CliWarrantVerifier for Ledger {
    async fn verify_and_consume(&self, warrant: &CliWarrant) -> Result<(), String> {
        self.attempts
            .lock()
            .unwrap()
            .push(warrant.action_id.clone());
        if !self.used.lock().unwrap().insert(warrant.action_id.clone()) {
            return Err("already consumed".into());
        }
        Ok(())
    }

    async fn complete_action(
        &self,
        action_id: &str,
        outcome: ActionOutcome,
        receipt_metadata: Value,
    ) -> Result<(), String> {
        if self.panic_on_completion.swap(false, Ordering::SeqCst) {
            panic!("fixture panic during completion");
        }
        if self.unavailable.load(Ordering::SeqCst) {
            return Err("offline".into());
        }
        self.receipts
            .lock()
            .unwrap()
            .push((action_id.to_owned(), outcome, receipt_metadata));
        Ok(())
    }
}

struct Credentials(Environment);

#[async_trait]
impl ScopedCredentialProvider for Credentials {
    async fn credentials_for(&self, org: &str, _: &str, _: &str) -> Result<Environment, String> {
        assert_eq!(org, ORG);
        Ok(self.0.clone())
    }
}

struct Fixture {
    dir: TempDir,
    ledger: Arc<Ledger>,
    journal: RunJournal,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let journal = RunJournal::new(dir.path().join("runs.jsonl"));
        Self {
            dir,
            journal,
            ledger: Arc::default(),
        }
    }

    fn marker(&self) -> PathBuf {
        self.dir.path().join("executed")
    }

    fn runner(
        &self,
        config: RunnerConfig,
        provider: impl ScopedCredentialProvider + 'static,
    ) -> ArchdCliRunner {
        ArchdCliRunner::new(
            config,
            self.journal.clone(),
            self.ledger.clone(),
            Arc::new(provider),
        )
    }

    fn dev(&self, path: impl Into<PathBuf>) -> ArchdCliRunner {
        self.runner(config(path), NoopCredentialProvider)
    }

    fn assert_no_effects(&self) {
        assert!(!self.marker().exists());
        assert!(self.journal.read_entries().unwrap().is_empty());
        assert!(self.ledger.receipts.lock().unwrap().is_empty());
    }

    fn entries(&self, end: JournalState) -> JournalEntry {
        let entries = self.journal.read_entries().unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[2].state, JournalState::Sealed);
        assert_eq!(entries[2].run_id, entries[1].run_id);
        assert_eq!(entries[0].state, JournalState::Started);
        assert_eq!(entries[0].run_id, entries[1].run_id);
        assert_eq!(entries[1].state, end);
        assert!(entries[1].finished_at_unix.is_some());
        entries[1].clone()
    }

    fn receipt(&self, outcome: ActionOutcome) -> Value {
        let receipts = self.ledger.receipts.lock().unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].0, "action-1");
        assert_eq!(receipts[0].1, outcome);
        let value = &receipts[0].2;
        for key in [
            "run_id",
            "org_id",
            "queue_name",
            "binary_id",
            "payload_sha256",
            "exit_code",
            "timed_out",
            "stdout_truncated",
            "stderr_truncated",
            "isolation_policy",
        ] {
            assert!(value.get(key).is_some(), "missing {key}");
        }
        let journal = fs::read_to_string(self.dir.path().join("runs.jsonl")).unwrap();
        for secret in [TOKEN, CREDENTIAL, VENDOR, "warrant_token"] {
            assert!(!value.to_string().contains(secret));
            assert!(!journal.contains(secret));
        }
        value.clone()
    }
}

fn binding() -> RunnerQueueConfig {
    RunnerQueueConfig::new(QUEUE, ORG).unwrap()
}

fn config(path: impl Into<PathBuf>) -> RunnerConfig {
    let mut config = RunnerConfig::new(
        binding(),
        BinaryAllowlist::from([("tool".into(), AllowedBinary::new(path))]),
    );
    config.isolation_policy = IsolationPolicy::ExplicitHostDevOnly;
    config
}

fn request(args: &[&str]) -> CliExecutionRequest {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let warrant = CliWarrant {
        action_id: "action-1".into(),
        org_id: ORG.into(),
        risk: "high".into(),
        payload_sha256: cli_payload_sha256(ORG, QUEUE, "tool", &args).unwrap(),
        warrant_token: TOKEN.into(),
        expires_at_unix: u64::MAX,
    };
    CliExecutionRequest::new(&binding(), "tool", args, warrant)
}

async fn rejected(runner: &ArchdCliRunner, req: CliExecutionRequest, code: &str) {
    let err = runner.execute(req).await.unwrap_err();
    assert_eq!(err.code(), code);
    assert!(!format!("{err:?}").contains(TOKEN));
}

#[test]
fn exact_queue_and_digest_contract() {
    for q in [
        "",
        "flows-runner-",
        "flows-runner-A",
        "flows-runner-a_b",
        "flows-runner-a\n",
        "flows-runner-ü",
        "flows-runner-a/b",
        "xflows-runner-a",
    ] {
        assert_eq!(
            RunnerQueueConfig::new(q, ORG).unwrap_err().code(),
            "CLI_INVALID_QUEUE"
        );
    }
    for org in ["", "org.name", "org ", "ß", "\0", "org\n", &"a".repeat(129)] {
        assert_eq!(
            RunnerQueueConfig::new(QUEUE, org).unwrap_err().code(),
            "CLI_INVALID_ORG"
        );
    }
    let max = format!("flows-runner-{}", "-".repeat(115));
    assert!(RunnerQueueConfig::new(&max, "A".repeat(128)).is_ok());
    assert!(RunnerQueueConfig::new(max + "a", ORG).is_err());
    let expected = Sha256::digest(b"archway.flows.cli_action.v1\0{\"args\":[\"hi\"],\"binary_id\":\"tool\",\"org_id\":\"Org_7\",\"queue_name\":\"flows-runner-tenant-7\"}");
    let warrant = request(&["hi"]).warrant.unwrap();
    assert_eq!(warrant.payload_sha256, hex::encode(expected));
    assert!(!format!("{warrant:?}").contains(TOKEN));
    assert_eq!(json!(ActionOutcome::Unknown), "unknown");
    assert_eq!(json!(ActionOutcome::Succeeded), "succeeded");
    assert_eq!(json!(ActionOutcome::Failed), "failed");
}

#[tokio::test]
async fn default_policy_requires_every_layer() {
    let f = Fixture::new();
    let mut cfg = config("/bin/echo");
    cfg.isolation_policy = IsolationPolicy::default();
    cfg.allowlist.get_mut("tool").unwrap().expected_sha256 =
        Some(hex::encode(Sha256::digest(fs::read("/bin/echo").unwrap())));
    assert_eq!(cfg.isolation_policy, IsolationPolicy::RequireLinuxSandbox);
    let runner = f.runner(cfg, NoopCredentialProvider);
    let probe = probe_linux_isolation();
    #[cfg(not(target_os = "linux"))]
    assert!(matches!(probe, Err(CliError::IsolationUnavailable { .. })));
    if let Ok(report) = probe {
        assert!(
            report.enforced
                && report.namespaces_supported
                && report.no_new_privs_supported
                && report.seccomp_supported
        );
        let result = runner.execute(request(&["isolated"])).await.unwrap();
        assert_eq!(result.stdout, "isolated\n");
    } else {
        rejected(&runner, request(&[]), "CLI_ISOLATION_UNAVAILABLE").await;
        f.assert_no_effects();
        assert!(f.ledger.attempts.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn invalid_binding_warrant_and_limits_never_reach_consumption_or_exec() {
    let f = Fixture::new();
    let runner = f.dev("/usr/bin/touch");
    let marker = f.marker();
    let base = request(&[marker.to_str().unwrap()]);
    type Change = fn(&mut CliExecutionRequest);
    let cases: &[(&str, Change)] = &[
        ("CLI_WARRANT_MISSING", |r| r.warrant = None),
        ("CLI_WARRANT_MISSING", |r| {
            r.warrant.as_mut().unwrap().warrant_token.clear()
        }),
        ("CLI_WARRANT_MISSING", |r| {
            r.warrant.as_mut().unwrap().action_id.clear()
        }),
        ("CLI_HIGH_RISK_REQUIRED", |r| {
            r.warrant.as_mut().unwrap().risk = "medium".into()
        }),
        ("CLI_TENANT_MISMATCH", |r| {
            r.warrant.as_mut().unwrap().org_id = "other".into()
        }),
        ("CLI_TENANT_MISMATCH", |r| r.org_id = "other".into()),
        ("CLI_QUEUE_MISMATCH", |r| {
            r.queue_name = "flows-runner-other".into()
        }),
        ("CLI_INVALID_QUEUE", |r| {
            r.queue_name = "flows-runner-Upper".into()
        }),
        ("CLI_INVALID_ORG", |r| r.org_id = "org/7".into()),
        ("CLI_WARRANT_PAYLOAD_MISMATCH", |r| {
            r.args.push(r.args[0].clone())
        }),
        ("CLI_WARRANT_REJECTED", |r| {
            r.warrant.as_mut().unwrap().expires_at_unix = 0
        }),
        ("CLI_INVALID_LIMITS", |r| r.limits.timeout_ms = 0),
        ("CLI_INVALID_LIMITS", |r| {
            r.limits.timeout_ms = MAX_TIMEOUT_MS + 1
        }),
        ("CLI_INVALID_LIMITS", |r| {
            r.limits.max_stdout_bytes = MAX_OUTPUT_BYTES + 1
        }),
        ("CLI_INVALID_LIMITS", |r| {
            r.limits.max_stderr_bytes = MAX_OUTPUT_BYTES + 1
        }),
    ];
    for (code, change) in cases {
        let mut req = base.clone();
        change(&mut req);
        rejected(&runner, req, code).await;
    }
    f.assert_no_effects();
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn single_use_warrant_cannot_repeat_effect() {
    let f = Fixture::new();
    let runner = f.dev("/usr/bin/touch");
    let marker = f.marker();
    let req = request(&[marker.to_str().unwrap()]);
    assert_eq!(
        runner.execute(req.clone()).await.unwrap().exit_code,
        Some(0)
    );
    assert!(marker.exists());
    fs::rename(&marker, f.dir.path().join("first")).unwrap();
    let before = f.journal.read_entries().unwrap();
    rejected(&runner, req, "CLI_WARRANT_REJECTED").await;
    assert!(!marker.exists());
    assert_eq!(f.ledger.attempts.lock().unwrap().len(), 2);
    assert_eq!(f.journal.read_entries().unwrap(), before);
    f.receipt(ActionOutcome::Succeeded);
}

#[tokio::test]
async fn untrusted_binaries_never_consume_a_warrant() {
    let f = Fixture::new();
    let marker = f.marker();
    let req = request(&[marker.to_str().unwrap()]);
    let mut cfg = config("/usr/bin/touch");
    cfg.allowlist.clear();
    rejected(
        &f.runner(cfg, NoopCredentialProvider),
        req.clone(),
        "CLI_BINARY_NOT_ALLOWED",
    )
    .await;

    for hash in ["0".repeat(64), "A".repeat(64), "invalid".into()] {
        let mut cfg = config("/usr/bin/touch");
        cfg.allowlist.get_mut("tool").unwrap().expected_sha256 = Some(hash);
        rejected(
            &f.runner(cfg, NoopCredentialProvider),
            req.clone(),
            "CLI_BINARY_HASH_MISMATCH",
        )
        .await;
    }
    for target in ["/usr/bin/touch", "/bin/sh"] {
        let link = f.dir.path().join(if target == "/bin/sh" {
            "benign"
        } else {
            "outside"
        });
        symlink(target, &link).unwrap();
        rejected(&f.dev(link), req.clone(), "CLI_SYMLINK_NOT_ALLOWED").await;
    }
    for path in [
        "/bin/sh",
        "/bin/bash",
        "/bin/PwSh.ExE",
        "/bin/dash",
        "/bin/fish",
        "/bin/tcsh",
    ] {
        rejected(&f.dev(path), req.clone(), "CLI_SHELL_NOT_ALLOWED").await;
    }
    let plain = f.dir.path().join("plain");
    fs::write(&plain, b"plain text").unwrap();
    for path in [
        Path::new("touch"),
        Path::new("/usr/bin/../bin/touch"),
        f.dir.path(),
        &plain,
    ] {
        rejected(&f.dev(path), req.clone(), "CLI_INVALID_BINARY_PATH").await;
    }
    rejected(
        &f.dev("/usr/bin/env"),
        request(&["/bin/sh"]),
        "CLI_INVALID_ARGUMENT",
    )
    .await;
    f.assert_no_effects();
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn argument_policy_checks_every_argument_and_global_caps() {
    let f = Fixture::new();
    let mut cfg = config("/bin/echo");
    let allowed = cfg.allowlist.get_mut("tool").unwrap();
    allowed.max_args = usize::MAX;
    allowed.max_arg_bytes = usize::MAX;
    let runner = f.runner(cfg, NoopCredentialProvider);
    for req in [
        request(&["x\0y"]),
        request(&["a"; 129]),
        request(&[&"ü".repeat(32769)]),
        request(&["a".repeat(65536).as_str(); 5]),
    ] {
        rejected(&runner, req, "CLI_INVALID_ARGUMENT").await;
    }
    rejected(
        &f.dev("/bin/echo"),
        request(&[&"x".repeat(8193)]),
        "CLI_INVALID_ARGUMENT",
    )
    .await;
    for prefixes in [vec![], vec!["--ok".into()]] {
        let mut cfg = config("/bin/echo");
        cfg.allowlist.get_mut("tool").unwrap().allowed_arg_prefixes = Some(prefixes);
        rejected(
            &f.runner(cfg, NoopCredentialProvider),
            request(&["--ok", "bad"]),
            "CLI_INVALID_ARGUMENT",
        )
        .await;
    }
    f.assert_no_effects();
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn hashed_echo_succeeds_with_exact_receipt_and_private_journal() {
    let f = Fixture::new();
    let mut cfg = config("/bin/echo");
    cfg.allowlist.get_mut("tool").unwrap().expected_sha256 =
        Some(hex::encode(Sha256::digest(fs::read("/bin/echo").unwrap())));
    let req = request(&["ok", "no $HOME expansion"]);
    let digest = req.warrant.as_ref().unwrap().payload_sha256.clone();
    let output = f
        .runner(cfg, NoopCredentialProvider)
        .execute(req)
        .await
        .unwrap();
    assert_eq!(output.exit_code, Some(0));
    assert_eq!(output.stdout, "ok no $HOME expansion\n");
    assert!(output.stderr.is_empty());
    assert!(!output.stdout_truncated && !output.stderr_truncated);
    assert_eq!(f.ledger.attempts.lock().unwrap().len(), 1);
    let entry = f.entries(JournalState::Succeeded);
    assert_eq!(entry.run_id, output.run_id);
    assert_eq!(entry.exit_code, Some(0));
    assert_eq!(entry.payload_sha256, digest);
    assert_eq!(
        fs::metadata(f.dir.path().join("runs.jsonl"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        f.receipt(ActionOutcome::Succeeded),
        json!({
            "run_id": output.run_id, "org_id": ORG, "queue_name": QUEUE,
            "binary_id": "tool", "payload_sha256": digest, "exit_code": 0, "timed_out": false,
            "stdout_truncated": false, "stderr_truncated": false, "isolation_policy": "explicit_host_dev_only"
        })
    );
    assert!(f.journal.recover_interrupted_runs().unwrap().is_empty());
}

fn credentials() -> Credentials {
    Credentials(Environment::from([
        ("SCOPED_API_TOKEN".into(), CREDENTIAL.into()),
        ("SHORT".into(), "scoped-test".into()),
    ]))
}

static HOST_ENV: Mutex<()> = Mutex::new(());

#[test]
fn host_secret_is_invisible_and_scratch_is_ephemeral() {
    // Set the host variable before starting a fresh test process. Mutating
    // libc's environment while other test threads run would be unsound.
    let _guard = HOST_ENV.lock().unwrap();
    if std::env::var_os("FLOWS_RUNNER_ENV_FIXTURE").is_none() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "host_secret_is_invisible_and_scratch_is_ephemeral",
            ])
            .env("FLOWS_RUNNER_ENV_FIXTURE", "1")
            .env("FLOWS_TEST_HOST_SECRET", "super_secret_host_val")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    assert_eq!(
        std::env::var("FLOWS_TEST_HOST_SECRET").unwrap(),
        "super_secret_host_val"
    );
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let f = Fixture::new();
        let mut cfg = config("/usr/bin/env");
        cfg.static_env.insert("STATIC_OK".into(), "yes".into());
        let output = f
            .runner(cfg, credentials())
            .execute(request(&[]))
            .await
            .unwrap();
        let env = &output.stdout;
        assert!(!env.contains("FLOWS_TEST_HOST_SECRET"));
        assert!(!env.contains("super_secret_host_val"));
        assert!(!env.contains(CREDENTIAL));
        assert!(
            env.lines()
                .any(|line| line == "SCOPED_API_TOKEN=[REDACTED]")
        );
        assert!(env.lines().any(|line| line == "STATIC_OK=yes"));
        assert!(env.lines().any(|line| line == "PATH="));
        let home = env
            .lines()
            .find_map(|line| line.strip_prefix("HOME="))
            .unwrap();
        assert!(home.contains("flows-cli-run-"));
        assert!(env.lines().any(|line| line == format!("TMPDIR={home}")));
        assert!(!Path::new(home).exists());
        f.receipt(ActionOutcome::Succeeded);

        let pwd = Fixture::new()
            .dev("/bin/pwd")
            .execute(request(&[]))
            .await
            .unwrap()
            .stdout;
        assert!(pwd.contains("flows-cli-run-"));
        assert!(!Path::new(pwd.trim()).exists());
    });
}

#[tokio::test]
async fn secret_output_is_scrubbed_from_both_streams_and_nonzero_exit_is_sealed() {
    let f = Fixture::new();
    let pem = "-----BEGIN RSA PRIVATE KEY-----\nhidden-key-material\n-----END RSA PRIVATE KEY-----";
    let output = f
        .runner(config("/bin/echo"), credentials())
        .execute(request(&[
            CREDENTIAL,
            TOKEN,
            "\n",
            VENDOR,
            "\n",
            pem,
            "\nvisible",
        ]))
        .await
        .unwrap();
    assert!(!contains_secret(&output.stdout));
    for value in [
        CREDENTIAL,
        TOKEN,
        VENDOR,
        "hidden-key-material",
        "PRIVATE KEY",
    ] {
        assert!(!output.stdout.contains(value));
    }
    assert!(output.stdout.contains("[REDACTED]"));
    assert!(output.stdout.contains("visible"));
    f.receipt(ActionOutcome::Succeeded);

    let f = Fixture::new();
    let output = f
        .runner(config("/bin/ls"), credentials())
        .execute(request(&[CREDENTIAL, VENDOR]))
        .await
        .unwrap();
    assert_ne!(output.exit_code, Some(0));
    assert!(!output.stderr.contains(CREDENTIAL));
    assert!(!contains_secret(&output.stderr));
    assert!(output.stderr.contains("[REDACTED]"));
    assert_eq!(f.entries(JournalState::Failed).exit_code, output.exit_code);
    assert_eq!(
        f.receipt(ActionOutcome::Failed)["exit_code"],
        json!(output.exit_code)
    );
}

#[tokio::test]
async fn unsafe_static_or_scoped_environment_fails_closed() {
    for key in [
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_LIBRARY_PATH",
        "DYLD_FRAMEWORK_PATH",
        "PATH",
        "HOME",
        "TMPDIR",
        "IFS",
        "BASH_ENV",
        "ENV",
        "BASH_FUNC_x",
        "",
        "bad=key",
        "bad\0key",
    ] {
        let f = Fixture::new();
        let mut cfg = config("/usr/bin/touch");
        let env = Environment::from([(key.into(), "blocked".into())]);
        cfg.static_env = env.clone();
        let req = request(&[f.marker().to_str().unwrap()]);
        rejected(
            &f.runner(cfg, NoopCredentialProvider),
            req.clone(),
            "CLI_INVALID_ENVIRONMENT",
        )
        .await;
        f.assert_no_effects();
        assert!(f.ledger.attempts.lock().unwrap().is_empty());
        rejected(
            &f.runner(config("/usr/bin/touch"), Credentials(env)),
            req,
            "CLI_INVALID_ENVIRONMENT",
        )
        .await;
        assert!(!f.marker().exists());
        f.entries(JournalState::Failed);
        f.receipt(ActionOutcome::Failed);
    }
}

#[tokio::test]
async fn failed_start_journal_still_completes_without_exec() {
    let f = Fixture::new();
    let journal = RunJournal::new(f.dir.path().join("missing/runs.jsonl"));
    let runner = ArchdCliRunner::new(
        config("/usr/bin/touch"),
        journal,
        f.ledger.clone(),
        Arc::new(NoopCredentialProvider),
    );
    rejected(
        &runner,
        request(&[f.marker().to_str().unwrap()]),
        "CLI_JOURNAL_ERROR",
    )
    .await;
    assert!(!f.marker().exists());
    let receipts = f.ledger.receipts.lock().unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].1, ActionOutcome::Failed);
    assert_eq!(receipts[0].2["exit_code"], Value::Null);
}

#[tokio::test]
async fn runaway_writer_gets_bounded_capture_until_deadline() {
    let f = Fixture::new();
    let mut req = request(&["y"]);
    req.limits.max_stdout_bytes = 1024;
    req.limits.timeout_ms = 300;
    let start = Instant::now();
    let CliError::TimedOut {
        stdout,
        stdout_truncated,
        ..
    } = f.dev("/usr/bin/yes").execute(req).await.unwrap_err()
    else {
        panic!("infinite writer must run until the deadline");
    };
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!(stdout.len(), 1024);
    assert!(stdout_truncated);
    assert_eq!(f.receipt(ActionOutcome::Unknown)["stdout_truncated"], true);
}

#[tokio::test]
async fn caps_also_apply_after_utf8_conversion_and_redaction() {
    for (value, cap) in [("a", 1), ("ü", 1), (CREDENTIAL, 6), ("hi", 0)] {
        let f = Fixture::new();
        let mut req = request(&[value]);
        req.limits.max_stdout_bytes = cap;
        let output = f
            .runner(config("/bin/echo"), credentials())
            .execute(req)
            .await
            .unwrap();
        assert!(output.stdout.len() <= cap);
        assert!(output.stdout_truncated);
        assert!(!output.stdout.contains("scoped"));
        assert!(!contains_secret(&output.stdout));
    }
    let f = Fixture::new();
    let mut req = request(&["not-a-file"]);
    req.limits.max_stderr_bytes = 3;
    let output = f.dev("/bin/ls").execute(req).await.unwrap();
    assert!(output.stderr.len() <= 3 && output.stderr_truncated);
}

#[tokio::test]
async fn sleeping_process_is_killed_reaped_and_sealed_unknown() {
    let f = Fixture::new();
    let mut req = request(&["30"]);
    req.limits.timeout_ms = 250;
    let start = Instant::now();
    let err = f.dev("/bin/sleep").execute(req).await.unwrap_err();
    let elapsed = start.elapsed();
    assert!(elapsed >= Duration::from_millis(250) && elapsed < Duration::from_secs(2));
    let CliError::TimedOut { run_id, .. } = err else {
        panic!("unexpected error {err}")
    };
    assert_eq!(f.entries(JournalState::TimedOut).run_id, run_id);
    let receipt = f.receipt(ActionOutcome::Unknown);
    assert_eq!(receipt["timed_out"], true);
    assert_eq!(receipt["exit_code"], Value::Null);
    assert!(f.journal.recover_interrupted_runs().unwrap().is_empty());
}

fn orphan() -> JournalEntry {
    JournalEntry {
        run_id: "run-1".into(),
        action_id: "action-1".into(),
        org_id: ORG.into(),
        binary_id: "tool".into(),
        payload_sha256: "a".repeat(64),
        state: JournalState::Started,
        exit_code: None,
        started_at_unix: 123,
        finished_at_unix: None,
    }
}

#[tokio::test]
async fn orphan_recovery_is_idempotent_and_reconciles_unknown() {
    let f = Fixture::new();
    f.journal.append(&orphan()).unwrap();
    let runs = f.journal.recover_interrupted_runs().unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].action_id, "action-1");
    assert_eq!(
        f.journal.read_entries().unwrap()[1].finished_at_unix,
        Some(runs[0].recovered_at_unix)
    );
    assert_eq!(f.journal.recover_interrupted_runs().unwrap().len(), 1);
    assert_eq!(f.journal.read_entries().unwrap().len(), 2);
    let runner = f.dev("/bin/echo");
    assert_eq!(
        runner
            .recover_and_reconcile_interrupted_runs()
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(
        runner
            .recover_and_reconcile_interrupted_runs()
            .await
            .unwrap()
            .is_empty()
    );
    f.entries(JournalState::Unknown);
    let receipt = f.receipt(ActionOutcome::Unknown);
    assert_eq!(receipt["run_id"], "run-1");
    assert_eq!(receipt["org_id"], ORG);
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[test]
fn concurrent_scans_record_unknown_once_and_keep_unsealed_runs_visible() {
    let f = Fixture::new();
    for i in 0..8 {
        f.journal
            .append(&JournalEntry {
                run_id: i.to_string(),
                ..orphan()
            })
            .unwrap();
    }
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|_| scope.spawn(|| f.journal.recover_interrupted_runs().unwrap()))
            .collect();
        let count: usize = workers
            .into_iter()
            .map(|worker| worker.join().unwrap().len())
            .sum();
        assert_eq!(count, 32);
    });
    assert_eq!(f.journal.read_entries().unwrap().len(), 16);
}

#[test]
fn isolation_cli_reports_json_and_rejects_unknown_arguments() {
    let cli = env!("CARGO_BIN_EXE_flows-runner-archd");
    let check = Command::new(cli).arg("--check-isolation").output().unwrap();
    let report: Value = serde_json::from_slice(&check.stdout).unwrap();
    assert_eq!(report["enforced"], check.status.success());
    #[cfg(not(target_os = "linux"))]
    {
        assert_eq!(check.status.code(), Some(2));
        assert_eq!(report["enforced"], false);
    }
    for arg in ["-h", "--help"] {
        assert!(
            Command::new(cli)
                .arg(arg)
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    for args in [
        vec!["--unknown"],
        vec!["--check-isolation", "extra"],
        vec![],
    ] {
        assert!(
            !Command::new(cli)
                .args(args)
                .output()
                .unwrap()
                .status
                .success()
        );
    }
}

#[test]
fn request_and_warrant_reject_unknown_fields() {
    let mut req = json!({
        "queue_name": QUEUE, "org_id": ORG, "binary_id": "tool", "args": [],
        "warrant": {
            "action_id": "action-1", "org_id": ORG, "risk": "high",
            "payload_sha256": "digest", "warrant_token": TOKEN, "expires_at_unix": 123
        }
    });
    assert!(serde_json::from_value::<CliExecutionRequest>(req.clone()).is_ok());
    req["extra"] = json!(true);
    assert!(serde_json::from_value::<CliExecutionRequest>(req.clone()).is_err());
    req.as_object_mut().unwrap().remove("extra");
    req["warrant"]["extra"] = json!(true);
    assert!(serde_json::from_value::<CliWarrant>(req["warrant"].clone()).is_err());
    assert!(serde_json::from_value::<CliExecutionRequest>(req).is_err());
}

#[test]
fn isolation_diagnostics_do_not_echo_secrets() {
    let err = CliError::IsolationUnavailable {
        details: VENDOR.into(),
    };
    assert!(!format!("{err:?}").contains(VENDOR));
    assert!(
        !IsolationReport::unavailable(VENDOR.into())
            .details
            .contains(VENDOR)
    );
    assert_eq!(
        IsolationReport::unavailable("ordinary failure".into()).details,
        "ordinary failure"
    );
}

#[tokio::test]
async fn invalid_allowlist_configuration_fails_before_probing_or_consumption() {
    let f = Fixture::new();
    let mut cfg = config("/bin/echo");
    cfg.isolation_policy = IsolationPolicy::RequireLinuxSandbox;
    rejected(
        &f.runner(cfg, NoopCredentialProvider),
        request(&[]),
        "CLI_INVALID_CONFIG",
    )
    .await;
    let mut cfg = config("/bin/echo");
    cfg.allowlist.get_mut("tool").unwrap().allowed_arg_prefixes =
        Some(vec!["ok".into(), String::new()]);
    rejected(
        &f.runner(cfg, NoopCredentialProvider),
        request(&["other"]),
        "CLI_INVALID_CONFIG",
    )
    .await;
    f.assert_no_effects();
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn interpreter_and_launcher_basenames_are_denied() {
    let f = Fixture::new();
    for name in [
        "python",
        "python3",
        "perl",
        "node",
        "ruby",
        "php",
        "lua",
        "awk",
        "xargs",
        "busybox",
        "Python3.EXE",
    ] {
        rejected(
            &f.dev(f.dir.path().join(name)),
            request(&[]),
            "CLI_SHELL_NOT_ALLOWED",
        )
        .await;
    }
    f.assert_no_effects();
    assert!(f.ledger.attempts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn short_injected_credentials_fail_before_spawn() {
    for secret in ["", "1234567", "ééé"] {
        let f = Fixture::new();
        let runner = f.runner(
            config("/usr/bin/touch"),
            Credentials(Environment::from([("SCOPED".into(), secret.into())])),
        );
        rejected(
            &runner,
            request(&[f.marker().to_str().unwrap()]),
            "CLI_INVALID_ENVIRONMENT",
        )
        .await;
        assert!(!f.marker().exists());
        f.receipt(ActionOutcome::Failed);
    }
}

#[tokio::test]
async fn completion_failure_retries_the_original_receipt_until_sealed() {
    let f = Fixture::new();
    let runner = f.dev("/bin/echo");
    let mut req = request(&["truncated"]);
    req.limits.max_stdout_bytes = 3;
    f.ledger.unavailable.store(true, Ordering::SeqCst);
    rejected(&runner, req, "CLI_COMPLETION_FAILED").await;
    let before = f.journal.read_entries().unwrap();
    assert_eq!(before.len(), 2);
    assert_eq!(before[1].state, JournalState::Succeeded);
    assert_eq!(f.journal.recover_interrupted_runs().unwrap().len(), 1);
    assert!(matches!(
        runner.recover_and_reconcile_interrupted_runs().await,
        Err(CliError::Completion)
    ));
    assert_eq!(f.journal.read_entries().unwrap(), before);
    f.ledger.unavailable.store(false, Ordering::SeqCst);
    // A new runner must use the durable record, even if two startup scans race.
    let restarted = ArchdCliRunner::new(
        config("/bin/echo"),
        RunJournal::new(f.dir.path().join("runs.jsonl")),
        f.ledger.clone(),
        Arc::new(NoopCredentialProvider),
    );
    let (first, second) = tokio::join!(
        restarted.recover_and_reconcile_interrupted_runs(),
        restarted.recover_and_reconcile_interrupted_runs(),
    );
    assert_eq!(first.unwrap().len() + second.unwrap().len(), 1);
    assert!(
        runner
            .recover_and_reconcile_interrupted_runs()
            .await
            .unwrap()
            .is_empty()
    );
    let receipt = f.receipt(ActionOutcome::Succeeded);
    assert_eq!(receipt["run_id"], before[1].run_id);
    assert_eq!(receipt["stdout_truncated"], true);
    assert_eq!(receipt["exit_code"], 0);
    assert_eq!(f.ledger.attempts.lock().unwrap().len(), 1);
    f.entries(JournalState::Succeeded);
}

#[tokio::test]
async fn terminal_only_records_are_reconciled_with_their_actual_outcome() {
    for (state, outcome, exit) in [
        (JournalState::Succeeded, ActionOutcome::Succeeded, Some(0)),
        (JournalState::Failed, ActionOutcome::Failed, Some(1)),
        (JournalState::TimedOut, ActionOutcome::Unknown, None),
        (JournalState::Unknown, ActionOutcome::Unknown, None),
    ] {
        let f = Fixture::new();
        f.journal
            .append(&JournalEntry {
                state,
                exit_code: exit,
                finished_at_unix: Some(234),
                ..orphan()
            })
            .unwrap();
        let runner = f.dev("/bin/echo");
        assert_eq!(
            runner
                .recover_and_reconcile_interrupted_runs()
                .await
                .unwrap()
                .len(),
            1
        );
        let receipt = f.receipt(outcome);
        assert_eq!(receipt["timed_out"], state == JournalState::TimedOut);
        assert_eq!(receipt["exit_code"], json!(exit));
        assert!(f.journal.recover_interrupted_runs().unwrap().is_empty());
    }
}

#[test]
fn torn_tail_is_removed_before_recovery_or_append_but_complete_corruption_fails() {
    let f = Fixture::new();
    let path = f.dir.path().join("runs.jsonl");
    f.journal.append(&orphan()).unwrap();
    let append = |bytes: &[u8]| {
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(bytes)
            .unwrap()
    };
    append(b"{\"run_id\":\"torn");
    assert_eq!(
        f.journal.recover_interrupted_runs().unwrap()[0].run_id,
        "run-1"
    );
    let entries = f.journal.read_entries().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[1].state, JournalState::Unknown);
    append(&[0xff; 8193]);
    f.journal
        .append(&JournalEntry {
            run_id: "next".into(),
            ..orphan()
        })
        .unwrap();
    assert_eq!(f.journal.read_entries().unwrap().len(), 3);
    append(b"broken\n");
    append(&serde_json::to_vec(&orphan()).unwrap());
    append(b"\n");
    assert!(matches!(
        f.journal.recover_interrupted_runs(),
        Err(CliError::Journal)
    ));
    assert!(fs::read_to_string(path).unwrap().contains("broken\n"));
}

#[test]
fn wholly_torn_first_record_is_removed_and_a_caller_cannot_forge_a_seal() {
    let f = Fixture::new();
    let path = f.dir.path().join("runs.jsonl");
    f.journal.read_entries().unwrap();
    fs::write(&path, b"{").unwrap();
    assert!(f.journal.read_entries().unwrap().is_empty());
    assert_eq!(fs::metadata(path).unwrap().len(), 0);
    assert!(matches!(
        f.journal.append(&JournalEntry {
            state: JournalState::Sealed,
            ..orphan()
        }),
        Err(CliError::Journal)
    ));
}

#[test]
fn journal_with_group_or_world_permissions_is_rejected() {
    let f = Fixture::new();
    let path = f.dir.path().join("runs.jsonl");
    fs::write(&path, b"").unwrap();
    for mode in [0o644, 0o640, 0o601] {
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        assert!(matches!(f.journal.read_entries(), Err(CliError::Journal)));
        assert!(matches!(
            f.journal.append(&orphan()),
            Err(CliError::Journal)
        ));
        assert!(matches!(
            f.journal.recover_interrupted_runs(),
            Err(CliError::Journal)
        ));
    }
}

struct PanicProvider;
#[async_trait]
impl ScopedCredentialProvider for PanicProvider {
    async fn credentials_for(&self, _: &str, _: &str, _: &str) -> Result<Environment, String> {
        panic!("fixture panic after consumption");
    }
}

#[tokio::test]
async fn panic_after_consumption_is_sealed_unknown_without_false_truncation() {
    let f = Fixture::new();
    let runner = f.runner(config("/bin/echo"), PanicProvider);
    assert!(runner.execute(request(&[])).await.is_err());
    let receipt = f.receipt(ActionOutcome::Unknown);
    assert_eq!(receipt["stdout_truncated"], false);
    assert_eq!(receipt["stderr_truncated"], false);
    f.entries(JournalState::Unknown);
    assert!(
        runner
            .recover_and_reconcile_interrupted_runs()
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn panic_during_completion_records_unknown_before_sealing() {
    let f = Fixture::new();
    f.ledger.panic_on_completion.store(true, Ordering::SeqCst);
    let runner = f.dev("/bin/echo");
    rejected(&runner, request(&[]), "CLI_SETUP_FAILED").await;
    let states: Vec<_> = f
        .journal
        .read_entries()
        .unwrap()
        .into_iter()
        .map(|e| e.state)
        .collect();
    assert_eq!(
        states,
        [
            JournalState::Started,
            JournalState::Succeeded,
            JournalState::Unknown,
            JournalState::Sealed
        ]
    );
    f.receipt(ActionOutcome::Unknown);
    assert!(runner.recover_interrupted_runs().await.unwrap().is_empty());
}

struct BlockingProvider {
    started: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}
#[async_trait]
impl ScopedCredentialProvider for BlockingProvider {
    async fn credentials_for(&self, _: &str, _: &str, _: &str) -> Result<Environment, String> {
        self.started.notify_one();
        self.resume.notified().await;
        Ok(Environment::new())
    }
}

#[tokio::test]
async fn recovery_waits_for_active_execution_even_when_the_caller_cancels() {
    let f = Fixture::new();
    let started = Arc::new(tokio::sync::Notify::new());
    let resume = Arc::new(tokio::sync::Notify::new());
    let runner = f.runner(
        config("/bin/echo"),
        BlockingProvider {
            started: started.clone(),
            resume: resume.clone(),
        },
    );
    let executor = runner.clone();
    let caller = tokio::spawn(async move { executor.execute(request(&[])).await });
    tokio::time::timeout(Duration::from_secs(3), started.notified())
        .await
        .unwrap();
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    assert!(matches!(
        f.journal.recover_interrupted_runs(),
        Err(CliError::Journal)
    ));
    let recovery = async {
        tokio::join!(
            runner.recover_interrupted_runs(),
            runner.recover_and_reconcile_interrupted_runs()
        )
    };
    tokio::pin!(recovery);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut recovery)
            .await
            .is_err()
    );
    assert_eq!(f.journal.read_entries().unwrap().len(), 1);
    resume.notify_one();
    let (pending, retried) = tokio::time::timeout(Duration::from_secs(3), recovery)
        .await
        .unwrap();
    assert!(pending.unwrap().is_empty());
    assert!(retried.unwrap().is_empty());
    f.entries(JournalState::Succeeded);
    f.receipt(ActionOutcome::Succeeded);
}

// Reuse this native executable so the fixture goes through the real binary
// checks, process group, pipes, and environment without a shell or script.
#[test]
#[ignore = "invoked by the runner with a specific child fixture mode"]
fn runner_child_fixture() {
    let Ok(mode) = std::env::var("FIXTURE_MODE") else {
        return;
    };
    match mode.as_str() {
        "noisy" => {
            for stream in [
                &mut std::io::stdout() as &mut dyn Write,
                &mut std::io::stderr(),
            ] {
                stream.write_all(b"initial-marker").unwrap();
                stream.write_all(&vec![b'x'; 512 * 1024]).unwrap();
                stream.flush().unwrap();
            }
        }
        "descendant" => {
            let mut sleep = Command::new("/bin/sleep").arg("5").spawn().unwrap();
            println!("sleep-pid={}", sleep.id());
            std::io::stdout().flush().unwrap();
            if std::env::var_os("WAIT_FOR_SLEEP").is_none() {
                // Leave the inherited pipes open in the background process.
                std::process::exit(0);
            }
            sleep.wait().unwrap();
        }
        "scratch" => {
            fs::create_dir_all("nested/locked").unwrap();
            fs::write("nested/locked/file", b"data").unwrap();
            symlink(std::env::var("OUTSIDE").unwrap(), "nested/link").unwrap();
            fs::set_permissions("nested/locked", fs::Permissions::from_mode(0o500)).unwrap();
            fs::set_permissions("nested", fs::Permissions::from_mode(0o500)).unwrap();
            println!("scratch={}", std::env::var("HOME").unwrap());
        }
        "scrub" => {
            let text = std::env::var("FIXTURE_OUTPUT").unwrap();
            print!("{text}");
            eprint!("{text}");
        }
        _ => panic!("unexpected fixture mode"),
    }
    std::io::stdout().flush().unwrap();
    std::process::exit(0);
}

fn fixture_command(mode: &str) -> (RunnerConfig, CliExecutionRequest) {
    let mut cfg = config(std::env::current_exe().unwrap().canonicalize().unwrap());
    cfg.static_env.insert("FIXTURE_MODE".into(), mode.into());
    let req = request(&[
        "--exact",
        "runner_child_fixture",
        "--ignored",
        "--nocapture",
        "--quiet",
    ]);
    (cfg, req)
}

#[tokio::test]
async fn finite_noisy_child_drains_both_pipes_and_retains_initial_bytes() {
    let (cfg, mut req) = fixture_command("noisy");
    req.limits.max_stdout_bytes = 128;
    req.limits.max_stderr_bytes = 128;
    let f = Fixture::new();
    let result = f
        .runner(cfg, NoopCredentialProvider)
        .execute(req)
        .await
        .unwrap();
    assert_eq!(result.exit_code, Some(0));
    assert!(result.stdout_truncated && result.stderr_truncated);
    for output in [result.stdout, result.stderr] {
        assert_eq!(output.len(), 128);
        assert!(output.contains("initial-marker"));
    }
    f.receipt(ActionOutcome::Succeeded);
}

#[tokio::test]
async fn normal_exit_and_timeout_kill_grandchild_and_preserve_captured_pid() {
    for wait in [false, true] {
        let (mut cfg, mut req) = fixture_command("descendant");
        if wait {
            cfg.static_env.insert("WAIT_FOR_SLEEP".into(), "yes".into());
            req.limits.timeout_ms = 500;
        }
        let f = Fixture::new();
        let result = f.runner(cfg, credentials()).execute(req).await;
        let stdout = match result {
            Ok(result) if !wait => {
                assert_eq!(result.exit_code, Some(0));
                result.stdout
            }
            Err(CliError::TimedOut { stdout, .. }) if wait => stdout,
            other => panic!("unexpected result {other:?}"),
        };
        let pid = stdout
            .split_once("sleep-pid=")
            .unwrap()
            .1
            .lines()
            .next()
            .unwrap()
            .parse::<i32>()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            // SAFETY: signal 0 only queries whether this child still exists.
            if unsafe { libc::kill(pid, 0) } == -1 {
                assert_eq!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(libc::ESRCH)
                );
                break;
            }
            #[cfg(target_os = "linux")]
            if fs::read_to_string(format!("/proc/{pid}/stat"))
                .is_ok_and(|stat| stat.contains(") Z "))
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "background sleep is still running"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test]
async fn locked_scratch_tree_is_removed_without_chmod_following_symlinks() {
    let (mut cfg, req) = fixture_command("scratch");
    let f = Fixture::new();
    let outside = f.dir.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o500)).unwrap();
    cfg.static_env
        .insert("OUTSIDE".into(), outside.to_str().unwrap().into());
    let result = f
        .runner(cfg, NoopCredentialProvider)
        .execute(req)
        .await
        .unwrap();
    assert_eq!(result.exit_code, Some(0));
    let path = result.stdout.split_once("scratch=").unwrap().1.trim();
    assert!(path.contains("flows-cli-run-"));
    assert!(!Path::new(path).exists());
    assert_eq!(
        fs::metadata(outside).unwrap().permissions().mode() & 0o777,
        0o500
    );
}

#[tokio::test]
async fn both_streams_scrub_raw_encoded_and_split_credentials_without_truncation() {
    const RAW: &str = "zq?>+/= a:XY#%!*~";
    let variants = [
        RAW,
        "enE/PisvPSBhOlhZIyUhKn4=",
        "enE_PisvPSBhOlhZIyUhKn4",
        "7a713f3e2b2f3d20613a58592325212a7e",
        "7A713F3E2B2F3D20613A58592325212A7E",
        "zq%3F%3E%2B%2F%3D%20a%3AXY%23%25%21%2A~",
    ];
    let (mut cfg, req) = fixture_command("scrub");
    let text = format!(
        "{}|visible|{}|{}|{}",
        &RAW[RAW.len() - 8..],
        variants.join("|"),
        &variants[1][4..12],
        &RAW[..8]
    );
    cfg.static_env.insert("FIXTURE_OUTPUT".into(), text);
    let provider = Credentials(Environment::from([("SCOPED".into(), RAW.into())]));
    let f = Fixture::new();
    let result = f.runner(cfg, provider).execute(req).await.unwrap();
    assert_eq!(result.exit_code, Some(0));
    assert!(!result.stdout_truncated && !result.stderr_truncated);
    for stream in [result.stdout, result.stderr] {
        assert!(stream.contains("|visible|"));
        assert_eq!(stream.matches("[REDACTED]").count(), 9);
        for variant in variants {
            assert!(
                !variant
                    .as_bytes()
                    .windows(8)
                    .any(|window| stream.as_bytes().windows(8).any(|s| s == window))
            );
        }
    }
}
