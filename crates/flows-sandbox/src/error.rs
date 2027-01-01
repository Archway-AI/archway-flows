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

pub const MAX_DIAGNOSTIC_CHARS: usize = 256;

/// Sanitized, secret-scrubbed, length-bounded diagnostic returned alongside a closed SandboxError.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{}", self.display_message())]
pub struct SandboxFailure {
    pub error: SandboxError,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl SandboxFailure {
    pub const fn new(error: SandboxError) -> Self {
        Self {
            error,
            detail: None,
        }
    }

    pub fn with_detail(error: SandboxError, detail: Option<String>) -> Self {
        Self {
            error,
            detail: detail.and_then(|d| sanitize_diagnostic(&d)),
        }
    }

    pub const fn code(&self) -> &'static str {
        self.error.code()
    }

    fn display_message(&self) -> String {
        match &self.detail {
            Some(detail) => format!("{}: {detail}", self.error.code()),
            None => self.error.code().to_owned(),
        }
    }
}

impl From<SandboxError> for SandboxFailure {
    fn from(error: SandboxError) -> Self {
        Self::new(error)
    }
}

fn is_bidi_or_control(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'
        )
}

/// Normalize whitespace, scrub potential secrets, and bound length to MAX_DIAGNOSTIC_CHARS.
pub fn sanitize_diagnostic(raw: &str) -> Option<String> {
    let mut normalized = String::with_capacity(raw.len().min(MAX_DIAGNOSTIC_CHARS * 2));
    let mut prev_space = true;
    for ch in raw.chars() {
        if matches!(ch, '\n' | '\r' | '\t' | ' ') {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else if !is_bidi_or_control(ch) {
            normalized.push(ch);
            prev_space = false;
        }
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Scrub individual whitespace-delimited tokens that look like secrets.
    let mut scrubbed = String::with_capacity(trimmed.len());
    for (idx, token) in trimmed.split(' ').enumerate() {
        if idx > 0 {
            scrubbed.push(' ');
        }
        if flows_kernel::validate::secrets::contains_secret(token) {
            scrubbed.push_str("[REDACTED]");
        } else {
            scrubbed.push_str(token);
        }
    }

    // Final defense-in-depth check on the full string (catches multi-token secrets like "Bearer <tok>").
    let candidate = if flows_kernel::validate::secrets::contains_secret(&scrubbed)
        || flows_kernel::validate::secrets::inspect(&serde_json::Value::String(scrubbed.clone()))
            .is_err()
    {
        return None;
    } else {
        scrubbed
    };

    let bounded: String = candidate.chars().take(MAX_DIAGNOSTIC_CHARS).collect();
    let bounded = bounded.trim().to_owned();
    if bounded.is_empty() || flows_kernel::validate::secrets::contains_secret(&bounded) {
        return None;
    }
    Some(bounded)
}
