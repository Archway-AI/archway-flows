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
use tokio::time::{Instant, timeout_at};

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
            || (!non_secret && value.len() < scrubber::MIN_CREDENTIAL_BYTES)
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
    let scratch = Scratch(builder.tempdir().map_err(|_| CliError::Setup)?);
    let cwd = scratch.0.path();
    let resolved_path = &binary.resolved;
    let mut cmd = Command::new(resolved_path);
    cmd.args(&req.args)
        .env_clear()
        .env("PATH", &config.path)
        .env("HOME", cwd)
        .env("TMPDIR", cwd)
        .envs(&config.static_env)
        .envs(&credentials)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    if config.isolation_policy == IsolationPolicy::RequireLinuxSandbox {
        sandbox::configure_child(&mut cmd, &binary.file, cwd)?;
    }
    binary.recheck()?;
    if crate::now_unix()? >= warrant.expires_at_unix {
        return Err(CliError::WarrantRejected);
    }
    let mut child = cmd.spawn().map_err(sandbox::spawn_error)?;
    #[cfg(unix)]
    let group = ProcessGroup(child.id().ok_or(CliError::Spawn)?);
    drop(cmd);
    let limits = req.limits;
    let deadline = Instant::now() + Duration::from_millis(limits.timeout_ms);
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let wait = async {
        let status = timeout_at(deadline, child.wait()).await;
        // Descendants can still own both pipes. Kill the group before waiting for EOF.
        #[cfg(unix)]
        drop(group);
        if !matches!(status, Ok(Ok(_))) {
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        status
    };
    // Keep both read ends open through the wait, even if a drain hits the
    // deadline first. A premature SIGPIPE would mask a timeout.
    let (status, out, err) = tokio::join!(
        wait,
        capture(&mut stdout, limits.max_stdout_bytes, deadline),
        capture(&mut stderr, limits.max_stderr_bytes, deadline),
    );
    drop(scratch);
    let secrets = scrubber::Needles::new(
        credentials
            .values()
            .map(String::as_str)
            .chain([warrant.warrant_token.as_str()]),
    );
    let (stdout, stdout_truncated) =
        secrets.scrub(&out.bytes, out.truncated, limits.max_stdout_bytes);
    let (stderr, stderr_truncated) =
        secrets.scrub(&err.bytes, err.truncated, limits.max_stderr_bytes);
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

#[cfg(unix)]
struct ProcessGroup(u32);

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if self.0 > 1 {
            // SAFETY: process_group(0) made this child the leader of a private group.
            unsafe {
                libc::killpg(self.0 as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

struct Scratch(tempfile::TempDir);

#[cfg(unix)]
impl Drop for Scratch {
    fn drop(&mut self) {
        use std::ffi::CString;
        use std::fs;
        use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};

        // Restore traversal and deletion rights before TempDir removes the tree.
        let mut dirs = vec![self.0.path().to_owned()];
        while let Some(dir) = dirs.pop() {
            let Ok(meta) = fs::symlink_metadata(&dir) else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            if meta.permissions().mode() & 0o700 != 0o700 {
                let Ok(path) = CString::new(dir.as_os_str().as_bytes()) else {
                    continue;
                };
                // SAFETY: the path stays NUL-terminated and live throughout the syscall.
                unsafe {
                    libc::fchmodat(
                        libc::AT_FDCWD,
                        path.as_ptr(),
                        0o700,
                        libc::AT_SYMLINK_NOFOLLOW,
                    );
                }
            }
            if let Ok(entries) = fs::read_dir(dir) {
                for entry in entries.flatten() {
                    if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                        dirs.push(entry.path());
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
}

async fn capture(mut pipe: impl AsyncRead + Unpin, cap: usize, deadline: Instant) -> Capture {
    let mut output = Capture::default();
    let mut buffer = [0u8; 4096];
    loop {
        let n = match timeout_at(deadline, pipe.read(&mut buffer)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => n,
            Ok(Err(_)) | Err(_) => {
                output.truncated = true;
                break;
            }
        };
        let keep = n.min(cap - output.bytes.len());
        output.bytes.extend_from_slice(&buffer[..keep]);
        output.truncated |= keep < n;
    }
    output
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use tokio::io::AsyncWriteExt;
    use tokio::time::timeout;

    #[tokio::test]
    async fn cancellation_kills_the_group_without_dropping_the_child_handle() {
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let group = ProcessGroup(child.id().unwrap());
        let waiting = async {
            let _guard = group;
            child.wait().await
        };
        assert!(timeout(Duration::from_millis(10), waiting).await.is_err());
        let status = timeout(Duration::from_secs(2), child.wait())
            .await
            .expect("group survived cancellation")
            .unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }

    #[tokio::test]
    async fn held_pipe_preserves_bytes_on_deadline() {
        let (mut writer, reader) = tokio::io::duplex(32);
        writer.write_all(b"first bytes").await.unwrap();
        let output = capture(reader, 32, Instant::now() + Duration::from_millis(50)).await;
        assert_eq!(output.bytes, b"first bytes");
        assert!(output.truncated);
    }
}
