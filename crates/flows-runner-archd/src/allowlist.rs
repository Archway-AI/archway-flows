use crate::{CliError, IsolationPolicy};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use subtle::ConstantTimeEq;

const MAX_BINARY_BYTES: u64 = 256 * 1024 * 1024;
pub type BinaryAllowlist = BTreeMap<String, AllowedBinary>;

#[derive(Clone, Debug)]
pub struct AllowedBinary {
    pub canonical_path: PathBuf,
    pub expected_sha256: Option<String>,
    pub allowed_arg_prefixes: Option<Vec<String>>,
    pub max_args: usize,
    pub max_arg_bytes: usize,
}

impl AllowedBinary {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            canonical_path: path.into(),
            expected_sha256: None,
            allowed_arg_prefixes: None,
            max_args: 128,
            max_arg_bytes: 8192,
        }
    }

    pub(crate) fn validate_config(&self, policy: IsolationPolicy) -> Result<(), CliError> {
        if (policy == IsolationPolicy::RequireLinuxSandbox && self.expected_sha256.is_none())
            || self
                .allowed_arg_prefixes
                .as_ref()
                .is_some_and(|prefixes| prefixes.iter().any(String::is_empty))
        {
            return Err(CliError::InvalidConfig);
        }
        Ok(())
    }

    pub(crate) fn check(&self, args: &[String]) -> Result<CheckedBinary, CliError> {
        if args.len() > self.max_args.min(128)
            || args.iter().any(|arg| {
                arg.len() > self.max_arg_bytes.min(65536)
                    || arg.contains('\0')
                    || self.allowed_arg_prefixes.as_ref().is_some_and(|prefixes| {
                        !prefixes.iter().any(|prefix| arg.starts_with(prefix))
                    })
            })
            || args.iter().map(String::len).sum::<usize>() > 262_144
        {
            return Err(CliError::InvalidArgument);
        }

        let path = &self.canonical_path;
        if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
            return Err(CliError::InvalidBinaryPath);
        }
        reject_shell(path)?;
        let meta = fs::symlink_metadata(path).map_err(|_| CliError::InvalidBinaryPath)?;
        if meta.is_symlink() {
            return Err(CliError::SymlinkNotAllowed);
        }
        if !meta.is_file() {
            return Err(CliError::InvalidBinaryPath);
        }
        let resolved = path
            .canonicalize()
            .map_err(|_| CliError::InvalidBinaryPath)?;
        reject_shell(&resolved)?;
        // env is a useful diagnostic, but its command mode is a second launcher.
        if resolved.file_name().is_some_and(|name| name == "env") && !args.is_empty() {
            return Err(CliError::InvalidArgument);
        }

        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let mut file = options
            .open(&resolved)
            .map_err(|_| CliError::InvalidBinaryPath)?;
        let meta = file.metadata().map_err(|_| CliError::InvalidBinaryPath)?;
        if !meta.is_file() || meta.len() > MAX_BINARY_BYTES {
            return Err(CliError::InvalidBinaryPath);
        }
        #[cfg(unix)]
        if meta.mode() & 0o111 == 0 {
            return Err(CliError::InvalidBinaryPath);
        }

        // Reject scripts and text. Some exec implementations retry ENOEXEC via sh.
        let mut header = [0; 4];
        file.read_exact(&mut header)
            .and_then(|_| file.rewind())
            .map_err(|_| CliError::InvalidBinaryPath)?;
        #[cfg(target_os = "linux")]
        if &header != b"\x7fELF" {
            return Err(CliError::InvalidBinaryPath);
        }
        #[cfg(target_os = "macos")]
        if !matches!(
            u32::from_be_bytes(header),
            0xcafebabe | 0xcafebabf | 0xcffaedfe | 0xfeedfacf
        ) {
            return Err(CliError::InvalidBinaryPath);
        }

        let mut hash = Sha256::new();
        let size = std::io::copy(&mut (&file).take(MAX_BINARY_BYTES + 1), &mut hash)
            .map_err(|_| CliError::InvalidBinaryPath)?;
        if size != meta.len() {
            return Err(CliError::InvalidBinaryPath);
        }
        let digest = hex::encode(hash.finalize());
        if let Some(expected) = &self.expected_sha256
            && (expected.len() != 64
                || !expected
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || !bool::from(expected.as_bytes().ct_eq(digest.as_bytes())))
        {
            return Err(CliError::BinaryHashMismatch);
        }
        Ok(CheckedBinary {
            resolved,
            file,
            meta,
        })
    }
}

fn reject_shell(path: &Path) -> Result<(), CliError> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(CliError::InvalidBinaryPath)?
        .to_ascii_lowercase();
    if matches!(
        name.strip_suffix(".exe").unwrap_or(&name),
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "ash"
            | "ksh"
            | "csh"
            | "tcsh"
            | "mksh"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "python"
            | "python3"
            | "perl"
            | "node"
            | "ruby"
            | "php"
            | "lua"
            | "awk"
            | "xargs"
            | "busybox"
    ) {
        return Err(CliError::ShellNotAllowed);
    }
    Ok(())
}

pub(crate) struct CheckedBinary {
    pub resolved: PathBuf,
    pub file: File,
    meta: fs::Metadata,
}

impl CheckedBinary {
    // Refuse replacement or modification during the ledger/credential round trips.
    pub fn recheck(&self) -> Result<(), CliError> {
        let current =
            fs::symlink_metadata(&self.resolved).map_err(|_| CliError::InvalidBinaryPath)?;
        if !current.is_file() || current.len() != self.meta.len() {
            return Err(CliError::InvalidBinaryPath);
        }
        #[cfg(unix)]
        if current.dev() != self.meta.dev()
            || current.ino() != self.meta.ino()
            || current.ctime() != self.meta.ctime()
            || current.ctime_nsec() != self.meta.ctime_nsec()
        {
            return Err(CliError::BinaryHashMismatch);
        }
        Ok(())
    }
}
