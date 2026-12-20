use flows_kernel::validate::secrets::contains_secret;
use thiserror::Error;

// Keep provider messages, raw arguments, and OS paths out of diagnostics.
#[derive(Error)]
#[error("{}", self.code())]
pub enum CliError {
    InvalidConfig,
    InvalidQueue,
    InvalidOrg,
    QueueMismatch,
    TenantMismatch,
    MissingWarrant,
    HighRiskRequired,
    WarrantPayloadMismatch,
    WarrantRejected,
    BinaryNotAllowed,
    InvalidBinaryPath,
    SymlinkNotAllowed,
    ShellNotAllowed,
    BinaryHashMismatch,
    InvalidArgument,
    InvalidEnvironment,
    InvalidLimits,
    CredentialProvider,
    IsolationUnavailable {
        details: String,
    },
    Journal,
    Setup,
    Spawn,
    Wait,
    TimedOut {
        run_id: String,
        stdout: String,
        stderr: String,
        stdout_truncated: bool,
        stderr_truncated: bool,
    },
    Completion,
}

impl std::fmt::Debug for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

pub(crate) fn isolation_details(details: String) -> String {
    if contains_secret(&details) {
        "[REDACTED]".into()
    } else {
        details
    }
}

impl CliError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidConfig => "CLI_INVALID_CONFIG",
            Self::InvalidQueue => "CLI_INVALID_QUEUE",
            Self::InvalidOrg => "CLI_INVALID_ORG",
            Self::QueueMismatch => "CLI_QUEUE_MISMATCH",
            Self::TenantMismatch => "CLI_TENANT_MISMATCH",
            Self::MissingWarrant => "CLI_WARRANT_MISSING",
            Self::HighRiskRequired => "CLI_HIGH_RISK_REQUIRED",
            Self::WarrantPayloadMismatch => "CLI_WARRANT_PAYLOAD_MISMATCH",
            Self::WarrantRejected => "CLI_WARRANT_REJECTED",
            Self::BinaryNotAllowed => "CLI_BINARY_NOT_ALLOWED",
            Self::InvalidBinaryPath => "CLI_INVALID_BINARY_PATH",
            Self::SymlinkNotAllowed => "CLI_SYMLINK_NOT_ALLOWED",
            Self::ShellNotAllowed => "CLI_SHELL_NOT_ALLOWED",
            Self::BinaryHashMismatch => "CLI_BINARY_HASH_MISMATCH",
            Self::InvalidArgument => "CLI_INVALID_ARGUMENT",
            Self::InvalidEnvironment => "CLI_INVALID_ENVIRONMENT",
            Self::InvalidLimits => "CLI_INVALID_LIMITS",
            Self::CredentialProvider => "CLI_CREDENTIAL_PROVIDER",
            Self::IsolationUnavailable { .. } => "CLI_ISOLATION_UNAVAILABLE",
            Self::Journal => "CLI_JOURNAL_ERROR",
            Self::Setup => "CLI_SETUP_FAILED",
            Self::Spawn => "CLI_SPAWN_FAILED",
            Self::Wait => "CLI_WAIT_FAILED",
            Self::TimedOut { .. } => "CLI_TIMED_OUT",
            Self::Completion => "CLI_COMPLETION_FAILED",
        }
    }
}
