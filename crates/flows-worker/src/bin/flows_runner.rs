use std::{
    env,
    ffi::OsString,
    path::{Component, PathBuf},
    process::ExitCode,
    sync::Arc,
};

use flows_runner_archd::{
    AllowedBinary, BinaryAllowlist, IsolationReport, NoopCredentialProvider, RunJournal,
    RunnerConfig, RunnerQueueConfig, sandbox::check_isolation,
};
use flows_worker::bridge::{CliRunnerWorkerConfig, start_cli_runner_worker};
use serde::Deserialize;
use tracing_subscriber::EnvFilter;

type Error = Box<dyn std::error::Error + Send + Sync>;

const HELP_TEXT: &str = "\
Usage: flows-runner [serve | --check-isolation | --help]

Run the Archway Flows isolated CLI runner Temporal worker daemon.

Commands:
  serve              Start the CLI runner Temporal worker (default when omitted)
  --check-isolation  Probe Linux sandbox enforcement and print a JSON report
  --help, -h         Show this help message

Required environment variables for `serve`:
  ARCHWAY_FLOWS_RUNNER_ORG_ID          Tenant org ID bound to this runner queue
  ARCHWAY_FLOWS_RUNNER_QUEUE           Task queue name (must start with `flows-runner-`)
  ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON  JSON array of { binaryId, path, sha256 } entries
  ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH    Path to the runner's private JSONL journal
  ACTION_LEDGER_URL                    Action Ledger base URL
  ACTION_LEDGER_API_KEY                Action Ledger bearer token

Optional environment variables:
  TEMPORAL_ADDRESS                     Temporal server address (default: 127.0.0.1:7233)
  TEMPORAL_NAMESPACE                   Temporal namespace (default: default)
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Help,
    CheckIsolation,
    Serve,
}

fn parse_mode(args: impl IntoIterator<Item = OsString>) -> Result<Mode, &'static str> {
    let mut iter = args.into_iter();
    let first = iter.next();
    if iter.next().is_some() {
        return Err("Usage: flows-runner [serve | --check-isolation | --help]");
    }
    match first.as_deref().and_then(|s| s.to_str()) {
        None | Some("serve") => Ok(Mode::Serve),
        Some("--help" | "-h") => Ok(Mode::Help),
        Some("--check-isolation") => Ok(Mode::CheckIsolation),
        Some(_) => Err("Usage: flows-runner [serve | --check-isolation | --help]"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AllowlistEntry {
    binary_id: String,
    path: String,
    sha256: String,
    #[serde(default)]
    allowed_arg_prefixes: Option<Vec<String>>,
    #[serde(default)]
    max_args: Option<usize>,
    #[serde(default)]
    max_arg_bytes: Option<usize>,
}

fn valid_binary_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && !id.starts_with('.')
}

fn valid_sha256_hex(hex_digest: &str) -> bool {
    hex_digest.len() == 64
        && hex_digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_allowlist_json(raw: &str) -> Result<BinaryAllowlist, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON cannot be empty".into());
    }
    let entries: Vec<AllowlistEntry> =
        serde_json::from_str(trimmed).map_err(|_| "invalid ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON")?;
    if entries.is_empty() {
        return Err("ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON must contain at least one binary".into());
    }
    let mut allowlist = BinaryAllowlist::new();
    for entry in entries {
        if !valid_binary_id(&entry.binary_id) {
            return Err(format!("invalid binaryId `{}` in allowlist", entry.binary_id).into());
        }
        let path = PathBuf::from(&entry.path);
        if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
            return Err(format!(
                "allowlist path for `{}` must be an absolute path without `..`",
                entry.binary_id
            )
            .into());
        }
        if !valid_sha256_hex(&entry.sha256) {
            return Err(format!(
                "allowlist sha256 for `{}` must be 64 lowercase hex characters",
                entry.binary_id
            )
            .into());
        }
        if let Some(prefixes) = &entry.allowed_arg_prefixes
            && prefixes.iter().any(String::is_empty)
        {
            return Err(format!(
                "allowedArgPrefixes for `{}` cannot contain empty strings",
                entry.binary_id
            )
            .into());
        }
        let mut allowed = AllowedBinary::new(path);
        allowed.expected_sha256 = Some(entry.sha256);
        allowed.allowed_arg_prefixes = entry.allowed_arg_prefixes;
        if let Some(max_args) = entry.max_args {
            if !(1..=128).contains(&max_args) {
                return Err(format!("maxArgs for `{}` must be 1..=128", entry.binary_id).into());
            }
            allowed.max_args = max_args;
        }
        if let Some(max_arg_bytes) = entry.max_arg_bytes {
            if !(1..=65_536).contains(&max_arg_bytes) {
                return Err(
                    format!("maxArgBytes for `{}` must be 1..=65536", entry.binary_id).into(),
                );
            }
            allowed.max_arg_bytes = max_arg_bytes;
        }
        if allowlist.insert(entry.binary_id.clone(), allowed).is_some() {
            return Err(format!("duplicate binaryId `{}` in allowlist", entry.binary_id).into());
        }
    }
    Ok(allowlist)
}

fn require_var(lookup: &impl Fn(&str) -> Option<String>, name: &str) -> Result<String, Error> {
    lookup(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{name} is required").into())
}

fn setting_var(lookup: &impl Fn(&str) -> Option<String>, name: &str, fallback: &str) -> String {
    lookup(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.to_owned())
}

fn load_config(lookup: impl Fn(&str) -> Option<String>) -> Result<CliRunnerWorkerConfig, Error> {
    let org_id = require_var(&lookup, "ARCHWAY_FLOWS_RUNNER_ORG_ID")?;
    let queue_name = require_var(&lookup, "ARCHWAY_FLOWS_RUNNER_QUEUE")?;
    let allowlist_raw = require_var(&lookup, "ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON")?;
    let journal_path = require_var(&lookup, "ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH")?;
    let ledger_url = require_var(&lookup, "ACTION_LEDGER_URL")?;
    let ledger_token = require_var(&lookup, "ACTION_LEDGER_API_KEY")?;

    let journal = PathBuf::from(&journal_path);
    if journal.components().any(|c| c == Component::ParentDir) {
        return Err("ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH cannot contain `..`".into());
    }

    let queue = RunnerQueueConfig::new(queue_name, org_id)
        .map_err(|err| format!("invalid runner queue/org configuration: {err}"))?;
    let allowlist = parse_allowlist_json(&allowlist_raw)?;
    let runner_config = RunnerConfig::new(queue, allowlist);

    Ok(CliRunnerWorkerConfig {
        temporal_address: setting_var(&lookup, "TEMPORAL_ADDRESS", "127.0.0.1:7233"),
        namespace: setting_var(&lookup, "TEMPORAL_NAMESPACE", "default"),
        runner_config,
        journal: RunJournal::new(journal),
        ledger_url,
        ledger_token,
        credentials: Arc::new(NoopCredentialProvider),
    })
}

fn ensure_isolation_available(report: &IsolationReport) -> Result<(), Error> {
    if !report.enforced {
        return Err(format!(
            "Linux sandbox isolation unavailable on {}: {}",
            report.platform, report.details
        )
        .into());
    }
    Ok(())
}

async fn run_serve() -> Result<(), Error> {
    flows_worker::init_crypto_provider();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let isolation = check_isolation();
    ensure_isolation_available(&isolation)?;

    let config = load_config(|name| env::var(name).ok())?;
    let queue_name = config.runner_config.queue.queue_name().to_owned();
    let org_id = config.runner_config.queue.org_id().to_owned();
    let handle = start_cli_runner_worker(config).await?;
    tracing::info!(queue = %queue_name, org_id = %org_id, "Flows CLI runner worker started");

    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let terminate = async {
        #[cfg(unix)]
        term.recv().await;
        #[cfg(not(unix))]
        std::future::pending::<()>().await;
    };
    tokio::select! {
        _ = terminate => {},
        _ = tokio::signal::ctrl_c() => {},
    }
    handle.shutdown().await
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match parse_mode(env::args_os().skip(1)) {
        Ok(Mode::Help) => {
            print!("{HELP_TEXT}");
            ExitCode::SUCCESS
        }
        Ok(Mode::CheckIsolation) => {
            let report = check_isolation();
            println!("{}", serde_json::json!(report));
            if report.enforced {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            }
        }
        Ok(Mode::Serve) => match run_serve().await {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                eprintln!("flows-runner failed: {err}");
                ExitCode::from(2)
            }
        },
        Err(usage) => {
            eprintln!("{usage}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flows_runner_archd::IsolationPolicy;
    use std::collections::BTreeMap;

    fn sample_env() -> BTreeMap<String, String> {
        BTreeMap::from([
            ("TEMPORAL_ADDRESS".into(), "127.0.0.1:7233".into()),
            ("TEMPORAL_NAMESPACE".into(), "default".into()),
            ("ARCHWAY_FLOWS_RUNNER_ORG_ID".into(), "org_demo".into()),
            (
                "ARCHWAY_FLOWS_RUNNER_QUEUE".into(),
                "flows-runner-org-demo".into(),
            ),
            (
                "ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON".into(),
                serde_json::json!([{
                    "binaryId": "jq",
                    "path": "/usr/bin/jq",
                    "sha256": "a".repeat(64)
                }])
                .to_string(),
            ),
            (
                "ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH".into(),
                "/var/lib/archway/runner.jsonl".into(),
            ),
            (
                "ACTION_LEDGER_URL".into(),
                "https://ledger.example.com".into(),
            ),
            ("ACTION_LEDGER_API_KEY".into(), "ledger_tok_test".into()),
        ])
    }

    #[test]
    fn cli_args_parse_help_check_isolation_serve_and_reject_unknown() {
        assert_eq!(parse_mode([]), Ok(Mode::Serve));
        assert_eq!(parse_mode([OsString::from("serve")]), Ok(Mode::Serve));
        assert_eq!(parse_mode([OsString::from("--help")]), Ok(Mode::Help));
        assert_eq!(parse_mode([OsString::from("-h")]), Ok(Mode::Help));
        assert_eq!(
            parse_mode([OsString::from("--check-isolation")]),
            Ok(Mode::CheckIsolation)
        );
        assert!(parse_mode([OsString::from("--unknown")]).is_err());
        assert!(parse_mode([OsString::from("serve"), OsString::from("extra")]).is_err());
    }

    #[test]
    fn allowlist_json_validates_paths_digests_uniqueness_and_limits() {
        let valid = serde_json::json!([{
            "binaryId": "tool.v1",
            "path": "/usr/local/bin/tool",
            "sha256": "0123456789abcdef".repeat(4),
            "allowedArgPrefixes": ["--json"],
            "maxArgs": 16,
            "maxArgBytes": 1024
        }])
        .to_string();
        let parsed = parse_allowlist_json(&valid).unwrap();
        let entry = parsed.get("tool.v1").unwrap();
        assert_eq!(entry.canonical_path, PathBuf::from("/usr/local/bin/tool"));
        assert_eq!(
            entry.expected_sha256.as_deref(),
            Some("0123456789abcdef".repeat(4).as_str())
        );
        assert_eq!(entry.allowed_arg_prefixes, Some(vec!["--json".into()]));
        assert_eq!(entry.max_args, 16);
        assert_eq!(entry.max_arg_bytes, 1024);

        let digest = "b".repeat(64);
        for bad in [
            "".to_owned(),
            "[]".to_owned(),
            "not-json".to_owned(),
            serde_json::json!([{"binaryId": "jq", "path": "relative/jq", "sha256": digest}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/../bin/jq", "sha256": digest}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/bin/jq", "sha256": "short"}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/bin/jq", "sha256": "A".repeat(64)}])
                .to_string(),
            serde_json::json!([
                {"binaryId": "jq", "path": "/usr/bin/jq", "sha256": digest},
                {"binaryId": "jq", "path": "/usr/bin/jq", "sha256": digest}
            ])
            .to_string(),
            serde_json::json!([{"binaryId": ".hidden", "path": "/usr/bin/jq", "sha256": digest}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/bin/jq", "sha256": digest, "extra": 1}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/bin/jq", "sha256": digest, "allowedArgPrefixes": [""]}])
                .to_string(),
            serde_json::json!([{"binaryId": "jq", "path": "/usr/bin/jq", "sha256": digest, "maxArgs": 0}])
                .to_string(),
        ] {
            assert!(parse_allowlist_json(&bad).is_err(), "expected error: {bad}");
        }
    }

    #[test]
    fn config_loading_enforces_required_vars_queue_prefix_and_linux_isolation_policy() {
        let env = sample_env();
        let config = load_config(|k| env.get(k).cloned()).unwrap();
        assert_eq!(config.temporal_address, "127.0.0.1:7233");
        assert_eq!(config.namespace, "default");
        assert_eq!(
            config.runner_config.queue.queue_name(),
            "flows-runner-org-demo"
        );
        assert_eq!(config.runner_config.queue.org_id(), "org_demo");
        assert_eq!(
            config.runner_config.isolation_policy,
            IsolationPolicy::RequireLinuxSandbox
        );
        assert_eq!(config.runner_config.allowlist.len(), 1);

        for required_key in [
            "ARCHWAY_FLOWS_RUNNER_ORG_ID",
            "ARCHWAY_FLOWS_RUNNER_QUEUE",
            "ARCHWAY_FLOWS_RUNNER_ALLOWLIST_JSON",
            "ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH",
            "ACTION_LEDGER_URL",
            "ACTION_LEDGER_API_KEY",
        ] {
            let mut missing = sample_env();
            missing.remove(required_key);
            assert!(
                load_config(|k| missing.get(k).cloned()).is_err(),
                "missing {required_key} must fail closed"
            );
        }

        let mut bad_queue = sample_env();
        bad_queue.insert(
            "ARCHWAY_FLOWS_RUNNER_QUEUE".into(),
            "not-a-runner-queue".into(),
        );
        assert!(load_config(|k| bad_queue.get(k).cloned()).is_err());

        let mut bad_journal = sample_env();
        bad_journal.insert(
            "ARCHWAY_FLOWS_RUNNER_JOURNAL_PATH".into(),
            "/tmp/../runner.jsonl".into(),
        );
        assert!(load_config(|k| bad_journal.get(k).cloned()).is_err());
    }

    #[test]
    fn isolation_preflight_fails_closed_when_unavailable() {
        let unavailable = IsolationReport::unavailable("Linux sandbox unavailable".into());
        assert!(ensure_isolation_available(&unavailable).is_err());

        let enforced = IsolationReport {
            platform: "linux",
            namespaces_supported: true,
            no_new_privs_supported: true,
            landlock_abi_version: Some(3),
            seccomp_supported: true,
            enforced: true,
            details: "ok".into(),
        };
        assert!(ensure_isolation_available(&enforced).is_ok());

        #[cfg(not(target_os = "linux"))]
        {
            let host_report = check_isolation();
            assert!(!host_report.enforced);
            assert!(ensure_isolation_available(&host_report).is_err());
        }
    }
}
