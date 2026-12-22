use crate::{
    CacheStats, HARD_MAX_MODULE_BYTES, SandboxError, SandboxExecutionResult, SandboxLimits,
    validation::parse_output,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio::time::timeout_at;

pub const PROTOCOL_MAGIC: &[u8; 5] = b"FJSR1";
pub const MAX_HEADER_BYTES: usize = 4 * 1024;
pub const PHASE_EXECUTION_STARTED: u8 = b'E';
pub const PHASE_RESPONSE: u8 = b'R';
pub(crate) const MAX_JS_CACHE_TOTAL_BYTES: usize = 8 * 1024 * 1024;

#[cfg(windows)]
const RUNNER_BIN_NAME: &str = "flows-js-runner.exe";
#[cfg(not(windows))]
const RUNNER_BIN_NAME: &str = "flows-js-runner";

pub fn trim_ascii_ws(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'))
}

pub fn max_compiled_bytes(max_module_bytes: usize) -> usize {
    max_module_bytes
        .saturating_mul(4)
        .max(64 * 1024)
        .min(HARD_MAX_MODULE_BYTES.saturating_mul(4))
}

pub fn validate_js_sizes(
    source_bytes: usize,
    compiled_bytes: usize,
    max_module_bytes: usize,
) -> Result<(), SandboxError> {
    if source_bytes > max_module_bytes || compiled_bytes > max_compiled_bytes(max_module_bytes) {
        return Err(SandboxError::ModuleTooLarge);
    }
    Ok(())
}

pub fn remaining_deadline(remaining_ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(remaining_ms.max(1))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JsLanguage {
    #[serde(alias = "js")]
    JavaScript,
    #[serde(alias = "ts")]
    TypeScript,
}

impl JsLanguage {
    pub fn parse_label(label: &str) -> Option<Self> {
        match label {
            "javascript" | "js" => Some(Self::JavaScript),
            "typescript" | "ts" => Some(Self::TypeScript),
            _ => None,
        }
    }

    fn tag(self) -> u8 {
        match self {
            Self::JavaScript => 1,
            Self::TypeScript => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsSource {
    pub language: JsLanguage,
    pub code: String,
}

impl JsSource {
    pub fn javascript(code: impl Into<String>) -> Self {
        Self {
            language: JsLanguage::JavaScript,
            code: code.into(),
        }
    }

    pub fn typescript(code: impl Into<String>) -> Self {
        Self {
            language: JsLanguage::TypeScript,
            code: code.into(),
        }
    }

    pub(crate) fn validate(&self, max_bytes: usize) -> Result<(), SandboxError> {
        if self.code.len() > max_bytes {
            return Err(SandboxError::ModuleTooLarge);
        }
        if trim_ascii_ws(&self.code).is_empty() {
            return Err(SandboxError::CompilationFailed);
        }
        Ok(())
    }

    pub(crate) fn key(&self) -> JsSourceKey {
        let mut digest = Sha256::new();
        digest.update([self.language.tag()]);
        digest.update(self.code.as_bytes());
        JsSourceKey(digest.finalize().into())
    }
}

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) struct JsSourceKey([u8; 32]);

struct CachedJsEntry {
    source_bytes: usize,
    compiled_module: Arc<str>,
    last_used: u128,
}

#[derive(Default)]
struct JsCacheState {
    entries: BTreeMap<JsSourceKey, CachedJsEntry>,
    total_bytes: usize,
    clock: u128,
    hits: u64,
    misses: u64,
}

pub(crate) struct JsSourceCache {
    capacity: usize,
    max_total_bytes: usize,
    state: Mutex<JsCacheState>,
}

impl JsSourceCache {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            max_total_bytes: MAX_JS_CACHE_TOTAL_BYTES,
            state: Mutex::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, JsCacheState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    pub(crate) fn stats(&self) -> CacheStats {
        let state = self.lock();
        CacheStats {
            len: state.entries.len(),
            capacity: self.capacity,
            hits: state.hits,
            misses: state.misses,
        }
    }

    pub(crate) fn lookup_key(
        &self,
        key: &JsSourceKey,
        max_bytes: usize,
    ) -> Result<Option<Arc<str>>, SandboxError> {
        let mut state = self.lock();
        state.clock += 1;
        let now = state.clock;
        if let Some(entry) = state.entries.get_mut(key) {
            validate_js_sizes(entry.source_bytes, entry.compiled_module.len(), max_bytes)?;
            entry.last_used = now;
            let compiled = Arc::clone(&entry.compiled_module);
            state.hits += 1;
            return Ok(Some(compiled));
        }
        Ok(None)
    }

    pub(crate) fn record_miss(&self) {
        self.lock().misses += 1;
    }

    pub(crate) fn insert(
        &self,
        key: JsSourceKey,
        source_bytes: usize,
        compiled_module: Arc<str>,
        max_bytes: usize,
    ) -> Result<(), SandboxError> {
        validate_js_sizes(source_bytes, compiled_module.len(), max_bytes)?;
        let entry_bytes = compiled_module.len();
        if self.capacity == 0 || entry_bytes > self.max_total_bytes {
            return Ok(());
        }
        let mut state = self.lock();
        state.clock += 1;
        let last_used = state.clock;
        if let Some(prev) = state.entries.remove(&key) {
            state.total_bytes = state.total_bytes.saturating_sub(prev.compiled_module.len());
        }
        while !state.entries.is_empty()
            && (state.entries.len() >= self.capacity
                || state.total_bytes.saturating_add(entry_bytes) > self.max_total_bytes)
        {
            let oldest = state
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(entry_key, _)| *entry_key);
            if let Some(oldest) = oldest
                && let Some(removed) = state.entries.remove(&oldest)
            {
                state.total_bytes = state
                    .total_bytes
                    .saturating_sub(removed.compiled_module.len());
            } else {
                break;
            }
        }
        state.total_bytes = state.total_bytes.saturating_add(entry_bytes);
        state.entries.insert(
            key,
            CachedJsEntry {
                source_bytes,
                compiled_module,
                last_used,
            },
        );
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunnerMode {
    CompileAndRun,
    RunCompiled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerRequestHeader {
    pub mode: RunnerMode,
    pub language: JsLanguage,
    pub limits: SandboxLimits,
    pub remaining_ms: u64,
    pub code_len: usize,
    pub input_len: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RunnerResponseMeta {
    Ok {
        output_bytes: usize,
        fuel_consumed: u64,
        output_json_len: usize,
        compiled_len: usize,
    },
    Err {
        error: SandboxError,
    },
}

fn resolve_js_runner_bin_from_exe(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let sibling = dir.join(RUNNER_BIN_NAME);
    if sibling.is_file() {
        return Some(sibling);
    }
    if dir.file_name().and_then(|n| n.to_str()) == Some("deps")
        && let Some(parent) = dir.parent()
    {
        let target_bin = parent.join(RUNNER_BIN_NAME);
        if target_bin.is_file() {
            return Some(target_bin);
        }
    }
    if dir.file_name().and_then(|n| n.to_str()) == Some("out")
        && let Some(build_dir) = dir.parent().and_then(Path::parent).and_then(Path::parent)
        && build_dir.file_name().and_then(|n| n.to_str()) == Some("build")
        && let Some(profile_dir) = build_dir.parent()
    {
        let target_bin = profile_dir.join(RUNNER_BIN_NAME);
        if target_bin.is_file() {
            return Some(target_bin);
        }
    }
    None
}

fn resolve_js_runner_bin() -> Result<PathBuf, SandboxError> {
    if let Some(override_path) = std::env::var_os("ARCHWAY_FLOWS_JS_RUNNER_BIN")
        && !override_path.is_empty()
    {
        let path = PathBuf::from(override_path);
        if path.is_file() {
            return Ok(path);
        }
        return Err(SandboxError::Trap);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(found) = resolve_js_runner_bin_from_exe(&exe)
    {
        return Ok(found);
    }
    Ok(PathBuf::from(RUNNER_BIN_NAME))
}

fn phase_error(execution_started: bool) -> SandboxError {
    if execution_started {
        SandboxError::Trap
    } else {
        SandboxError::CompilationFailed
    }
}

pub(crate) async fn execute_js_subprocess_with_cancel(
    mode: RunnerMode,
    language: JsLanguage,
    code_bytes: &[u8],
    input_bytes: &[u8],
    limits: &SandboxLimits,
    deadline: Instant,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<(SandboxExecutionResult, Option<String>), SandboxError> {
    if cancel_rx.try_recv().is_ok() {
        return Err(SandboxError::TimedOut);
    }
    let Some(remaining) = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
    else {
        return Err(SandboxError::TimedOut);
    };
    let runner_bin = resolve_js_runner_bin()?;
    let mut cmd = Command::new(runner_bin);
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|_| SandboxError::Trap)?;
    let header = RunnerRequestHeader {
        mode,
        language,
        limits: limits.clone(),
        remaining_ms: (remaining.as_millis() as u64).max(1),
        code_len: code_bytes.len(),
        input_len: input_bytes.len(),
    };
    let header_bytes = serde_json::to_vec(&header).map_err(|_| SandboxError::Trap)?;
    if header_bytes.len() > MAX_HEADER_BYTES {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(SandboxError::Trap);
    }

    let max_compiled = max_compiled_bytes(limits.max_module_bytes);

    let io_future = async {
        if let Some(mut stdin) = child.stdin.take() {
            let write_res = async {
                stdin.write_all(PROTOCOL_MAGIC).await?;
                stdin
                    .write_all(&(header_bytes.len() as u32).to_be_bytes())
                    .await?;
                stdin.write_all(&header_bytes).await?;
                stdin.write_all(code_bytes).await?;
                stdin.write_all(input_bytes).await?;
                stdin.flush().await?;
                Ok::<(), std::io::Error>(())
            }
            .await;
            drop(stdin);
            if let Err(err) = write_res
                && err.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(SandboxError::Trap);
            }
        }

        let Some(mut stdout) = child.stdout.take() else {
            return Err(SandboxError::Trap);
        };
        let mut execution_started = mode == RunnerMode::RunCompiled;
        let mut marker = [0u8; 1];
        loop {
            match stdout.read_exact(&mut marker).await {
                Ok(_) => match marker[0] {
                    PHASE_EXECUTION_STARTED => {
                        execution_started = true;
                    }
                    PHASE_RESPONSE => break,
                    _ => return Err(phase_error(execution_started)),
                },
                Err(_) => return Err(phase_error(execution_started)),
            }
        }
        let mut len_buf = [0u8; 4];
        if stdout.read_exact(&mut len_buf).await.is_err() {
            return Err(phase_error(execution_started));
        }
        let meta_len = u32::from_be_bytes(len_buf) as usize;
        if meta_len == 0 || meta_len > MAX_HEADER_BYTES {
            return Err(phase_error(execution_started));
        }
        let mut meta_buf = vec![0u8; meta_len];
        if stdout.read_exact(&mut meta_buf).await.is_err() {
            return Err(phase_error(execution_started));
        }
        let meta: RunnerResponseMeta =
            serde_json::from_slice(&meta_buf).map_err(|_| phase_error(execution_started))?;

        match meta {
            RunnerResponseMeta::Err { error } => {
                let status = child
                    .wait()
                    .await
                    .map_err(|_| phase_error(execution_started))?;
                if !status.success() {
                    return Err(phase_error(execution_started));
                }
                Err(error)
            }
            RunnerResponseMeta::Ok {
                output_bytes,
                fuel_consumed,
                output_json_len,
                compiled_len,
            } => {
                if output_json_len > limits.max_output_bytes
                    || output_bytes > limits.max_output_bytes
                {
                    return Err(SandboxError::OutputTooLarge);
                }
                if compiled_len > max_compiled {
                    return Err(SandboxError::ModuleTooLarge);
                }
                let mut output_buf = vec![0u8; output_json_len];
                if stdout.read_exact(&mut output_buf).await.is_err() {
                    return Err(phase_error(execution_started));
                }
                let compiled_module = if compiled_len > 0 {
                    let mut compiled_buf = vec![0u8; compiled_len];
                    if stdout.read_exact(&mut compiled_buf).await.is_err() {
                        return Err(phase_error(execution_started));
                    }
                    Some(
                        String::from_utf8(compiled_buf)
                            .map_err(|_| phase_error(execution_started))?,
                    )
                } else {
                    None
                };
                let status = child
                    .wait()
                    .await
                    .map_err(|_| phase_error(execution_started))?;
                if !status.success() {
                    return Err(phase_error(execution_started));
                }
                Ok((output_buf, output_bytes, fuel_consumed, compiled_module))
            }
        }
    };

    let outcome = tokio::select! {
        biased;
        _ = &mut cancel_rx => Err(SandboxError::TimedOut),
        timed = timeout_at(deadline.into(), io_future) => match timed {
            Ok(inner) => inner,
            Err(_) => Err(SandboxError::TimedOut),
        }
    };

    let (output_buf, output_bytes, fuel_consumed, compiled_module) = match outcome {
        Ok(ok) => ok,
        Err(err) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            if Instant::now() >= deadline {
                return Err(SandboxError::TimedOut);
            }
            return Err(err);
        }
    };

    if Instant::now() >= deadline {
        return Err(SandboxError::TimedOut);
    }

    let output = parse_output(&output_buf)?;
    if Instant::now() >= deadline {
        return Err(SandboxError::TimedOut);
    }
    Ok((
        SandboxExecutionResult {
            output,
            fuel_consumed: fuel_consumed.clamp(1, limits.max_fuel),
            output_bytes,
        },
        compiled_module,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_cache_enforces_compiled_size_on_lookup_and_total_byte_budget() {
        let cache = JsSourceCache {
            capacity: 16,
            max_total_bytes: 1024,
            state: Mutex::default(),
        };
        let s1 = JsSource::javascript("return 1;");
        let k1 = s1.key();
        let big_compiled: Arc<str> = Arc::from("x".repeat(700));
        cache
            .insert(k1, 16, Arc::clone(&big_compiled), 200)
            .unwrap();
        assert_eq!(cache.stats().len, 1);

        let s2 = JsSource::javascript("return 2;");
        let k2 = s2.key();
        cache
            .insert(k2, 16, Arc::from("y".repeat(700)), 200)
            .unwrap();
        assert_eq!(cache.stats().len, 1);
        assert!(cache.lookup_key(&k1, 200).unwrap().is_none());
        assert!(cache.lookup_key(&k2, 200).unwrap().is_some());
        assert_eq!(cache.lookup_key(&k2, 8), Err(SandboxError::ModuleTooLarge));

        let big_cache = JsSourceCache::new(4);
        let s3 = JsSource::javascript("return 3;");
        let k3 = s3.key();
        let compiled_large: Arc<str> = Arc::from("z".repeat(80 * 1024));
        big_cache
            .insert(k3, 16, Arc::clone(&compiled_large), 32 * 1024)
            .unwrap();
        assert!(big_cache.lookup_key(&k3, 32 * 1024).unwrap().is_some());
        assert_eq!(
            big_cache.lookup_key(&k3, 16 * 1024),
            Err(SandboxError::ModuleTooLarge)
        );
    }

    #[test]
    fn resolves_runner_bin_across_sibling_deps_and_cargo_build_dir_layouts() {
        let unique = format!(
            "flows-js-runner-resolve-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let profile = root.join("target/debug");
        let deps = profile.join("deps");
        let build_out = profile.join("build/flows-worker/ea7e46d38f5f940a/out");
        let unrelated = profile.join("other/flows-worker/ea7e46d38f5f940a/out");
        std::fs::create_dir_all(&deps).unwrap();
        std::fs::create_dir_all(&build_out).unwrap();
        std::fs::create_dir_all(&unrelated).unwrap();

        let runner = profile.join(RUNNER_BIN_NAME);
        std::fs::write(&runner, b"").unwrap();

        assert_eq!(
            resolve_js_runner_bin_from_exe(&profile.join("flows-worker")),
            Some(runner.clone())
        );
        assert_eq!(
            resolve_js_runner_bin_from_exe(&deps.join("test-bin")),
            Some(runner.clone())
        );
        assert_eq!(
            resolve_js_runner_bin_from_exe(&build_out.join("test-bin")),
            Some(runner)
        );
        assert_eq!(
            resolve_js_runner_bin_from_exe(&unrelated.join("test-bin")),
            None
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
