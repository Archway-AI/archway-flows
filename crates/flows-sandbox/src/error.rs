use serde::{Deserialize, Serialize};

/// Closed diagnostics. No guest data or interpreter error crosses this boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, thiserror::Error)]
#[error("{}", self.code())]
pub enum SandboxError {
    InvalidLimits,
    ModuleTooLarge,
    InputTooLarge,
    OutputTooLarge,
    CompilationFailed,
    DisallowedImport,
    MissingExport,
    OutOfFuel,
    MemoryLimitExceeded,
    TimedOut,
    Trap,
    InvalidOutputJson,
    OutputSecretDetected,
    UnsafeOutputKey,
}

impl SandboxError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidLimits => "SANDBOX_INVALID_LIMITS",
            Self::ModuleTooLarge => "SANDBOX_MODULE_TOO_LARGE",
            Self::InputTooLarge => "SANDBOX_INPUT_TOO_LARGE",
            Self::OutputTooLarge => "SANDBOX_OUTPUT_TOO_LARGE",
            Self::CompilationFailed => "SANDBOX_COMPILATION_FAILED",
            Self::DisallowedImport => "SANDBOX_DISALLOWED_IMPORT",
            Self::MissingExport => "SANDBOX_MISSING_EXPORT",
            Self::OutOfFuel => "SANDBOX_OUT_OF_FUEL",
            Self::MemoryLimitExceeded => "SANDBOX_MEMORY_LIMIT_EXCEEDED",
            Self::TimedOut => "SANDBOX_TIMED_OUT",
            Self::Trap => "SANDBOX_TRAP",
            Self::InvalidOutputJson => "SANDBOX_INVALID_OUTPUT_JSON",
            Self::OutputSecretDetected => "SANDBOX_OUTPUT_SECRET_DETECTED",
            Self::UnsafeOutputKey => "SANDBOX_UNSAFE_OUTPUT_KEY",
        }
    }
}
