use crate::allowlist::CheckedBinary;
use crate::{
    CliError, CliExecutionRequest, CliExecutionResult, CliWarrant, Environment, IsolationPolicy,
    RunnerConfig, ScopedCredentialProvider, sandbox, scrubber,
};
use flows_kernel::validate::secrets::contains_secret;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::task::JoinHandle;
use tokio::time::timeout;

pub(crate) fn validate_env(env: &Environment, non_secret: bool) -> Result<(), CliError> {
    for (key, value) in env {
        let upper = key.to_ascii_uppercase();
        if key.is_empty()
            || key.contains(['=', '\0'])
            || value.contains('\0')
            || upper.starts_with("BASH_FUNC_")
            || upper.starts_with("LD_")
            || upper.starts_with("DYLD_")
            || matches!(
                upper.as_str(),
                "PATH" | "HOME" | "TMPDIR" | "IFS" | "BASH_ENV" | "ENV"
            )
            || contains_secret(key)
            || (non_secret && contains_secret(value))
        {
            return Err(CliError::InvalidEnvironment);
        }
    }
    Ok(())
}

pub(crate) async fn execute(
    config: &RunnerConfig,
    provider: &dyn ScopedCredentialProvider,
    req: &CliExecutionRequest,
    warrant: &CliWarrant,
    run_id: &str,
    binary: CheckedBinary,
) -> Result<CliExecutionResult, CliError> {
    let credentials = provider
        .credentials_for(&req.org_id, &req.binary_id, &warrant.action_id)
        .await
        .map_err(|_| CliError::CredentialProvider)?;
    validate_env(&credentials, false)?;
    if credentials
        .keys()
        .any(|key| config.static_env.contains_key(key))
    {
        return Err(CliError::InvalidEnvironment);
    }
    let mut builder = tempfile::Builder::new();
    builder.prefix("flows-cli-run-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let scratch = builder.tempdir().map_err(|_| CliError::Setup)?;
    let resolved_path = &binary.resolved;
    let mut cmd = Command::new(resolved_path);
    cmd.args(&req.args)
        .env_clear()
        .env("PATH", &config.path)
        .env("HOME", scratch.path())
        .env("TMPDIR", scratch.path())
        .envs(&config.static_env)
        .envs(&credentials)
        .current_dir(scratch.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    if config.isolation_policy == IsolationPolicy::RequireLinuxSandbox {
        sandbox::configure_child(&mut cmd, &binary.file, scratch.path())?;
    }
    binary.recheck()?;
    if crate::now_unix()? >= warrant.expires_at_unix {
        return Err(CliError::WarrantRejected);
    }
    let mut child = cmd.spawn().map_err(sandbox::spawn_error)?;
    let pid = child.id();
    drop(cmd);
    let limits = req.limits;
    let stdout = tokio::spawn(capture(
        child.stdout.take().expect("piped stdout"),
        limits.max_stdout_bytes,
    ));
    let stderr = tokio::spawn(capture(
        child.stderr.take().expect("piped stderr"),
        limits.max_stderr_bytes,
    ));
    let status = timeout(Duration::from_millis(limits.timeout_ms), child.wait()).await;
    if !matches!(status, Ok(Ok(_))) {
        #[cfg(unix)]
        if let Some(pid) = pid
            && pid > 1
        {
            // SAFETY: this unreaped child was launched as leader of a new group.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    let (out, err) = tokio::join!(finish(stdout), finish(stderr));
    drop(scratch);
    let mut secrets: Vec<_> = credentials.values().map(String::as_str).collect();
    secrets.push(&warrant.warrant_token);
    secrets.retain(|s| !s.is_empty());
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let (stdout, stdout_truncated) =
        scrubber::scrub(&out.bytes, out.truncated, limits.max_stdout_bytes, &secrets);
    let (stderr, stderr_truncated) =
        scrubber::scrub(&err.bytes, err.truncated, limits.max_stderr_bytes, &secrets);
    match status {
        Ok(Ok(status)) => Ok(CliExecutionResult {
            run_id: run_id.into(),
            exit_code: status.code(),
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
        }),
        Ok(Err(_)) => Err(CliError::Wait),
        Err(_) => Err(CliError::TimedOut {
            run_id: run_id.into(),
            stdout,
            stderr,
            stdout_truncated,
            stderr_truncated,
        }),
    }
}

#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

async fn capture(mut pipe: impl AsyncRead + Unpin, cap: usize) -> Capture {
    let mut output = Capture::default();
    let mut buffer = [0u8; 4096];
    let mut discarded = 0;
    while discarded < 65_536 {
        let n = match pipe.read(&mut buffer).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => {
                output.truncated = true;
                break;
            }
        };
        let keep = n.min(cap - output.bytes.len());
        output.bytes.extend_from_slice(&buffer[..keep]);
        discarded += n - keep;
        output.truncated |= keep < n;
    }
    output
}

async fn finish(mut task: JoinHandle<Capture>) -> Capture {
    // A descendant may retain a pipe even after the leader exits.
    if let Ok(Ok(output)) = timeout(Duration::from_millis(150), &mut task).await {
        return output;
    }
    task.abort();
    Capture {
        bytes: Vec::new(),
        truncated: true,
    }
}
