//! Production fails closed unless the kernel accepts every required layer.
use crate::{CliError, error::isolation_details};
use serde::Serialize;
use std::fs::File;
use std::path::Path;
use tokio::process::Command;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IsolationPolicy {
    #[default]
    RequireLinuxSandbox,
    ExplicitHostDevOnly,
}

#[derive(Debug, Serialize)]
pub struct IsolationReport {
    pub platform: &'static str,
    pub namespaces_supported: bool,
    pub no_new_privs_supported: bool,
    pub landlock_abi_version: Option<i32>,
    pub seccomp_supported: bool,
    pub enforced: bool,
    pub details: String,
}

impl IsolationReport {
    pub fn unavailable(details: String) -> Self {
        Self {
            platform: std::env::consts::OS,
            namespaces_supported: false,
            no_new_privs_supported: false,
            landlock_abi_version: None,
            seccomp_supported: false,
            enforced: false,
            details: isolation_details(details),
        }
    }
}

fn unavailable(details: &str) -> CliError {
    CliError::IsolationUnavailable {
        details: isolation_details(details.into()),
    }
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod linux;

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
mod linux {
    use super::*;

    pub(super) fn probe() -> Result<IsolationReport, CliError> {
        Err(unavailable("Linux x86_64 or aarch64 sandbox required"))
    }

    pub(super) fn configure(_: &mut Command, _: &File, _: &Path) -> Result<(), CliError> {
        Err(unavailable("Linux sandbox unavailable"))
    }
}

pub fn probe_linux_isolation() -> Result<IsolationReport, CliError> {
    linux::probe()
}

pub fn check_isolation() -> IsolationReport {
    probe_linux_isolation().unwrap_or_else(|err| {
        let details = match err {
            CliError::IsolationUnavailable { details } => details,
            _ => err.to_string(),
        };
        IsolationReport::unavailable(details)
    })
}

pub(crate) fn configure_child(
    cmd: &mut Command,
    binary: &File,
    scratch: &Path,
) -> Result<(), CliError> {
    linux::configure(cmd, binary, scratch)
}

pub(crate) fn spawn_error(_err: std::io::Error) -> CliError {
    #[cfg(target_os = "linux")]
    if _err.raw_os_error() == Some(libc::ENOTRECOVERABLE) {
        return unavailable("child sandbox setup failed");
    }
    CliError::Spawn
}
