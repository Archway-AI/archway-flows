use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum HttpError {
    #[error("response byte limit exceeded")]
    ResponseTooLarge,
    #[error("destination blocked by SSRF policy")]
    SsrfBlocked,
    #[error("invalid request URL")]
    InvalidUrl,
    #[error("DNS resolution failed")]
    DnsResolutionFailed,
    #[error("redirect limit exceeded")]
    TooManyRedirects,
    #[error("cross-origin request replay blocked")]
    RedirectBlocked,
    #[error("request timed out")]
    Timeout,
    #[error("header secret resolution failed")]
    SecretResolutionFailed,
    #[error("header secret resolution temporarily unavailable")]
    SecretResolutionUnavailable,
    #[error(
        "configured Connect host does not expose the credential-broker endpoint /api/credentials/resolve; use env: secrets or Connect-proxied MCP tool calls instead"
    )]
    ConnectSecretBrokerUnsupported,
    #[error("invalid HTTP configuration")]
    InvalidConfig,
    #[error("HTTP request failed")]
    RequestFailed,
    #[error("invalid pagination response")]
    PaginationError,
    #[error("idempotency deduplication window exceeded")]
    IdempotencyWindowExceeded,
}

impl HttpError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ResponseTooLarge => "RESPONSE_TOO_LARGE",
            Self::SsrfBlocked => "SSRF_BLOCKED",
            Self::InvalidUrl => "INVALID_URL",
            Self::DnsResolutionFailed => "DNS_RESOLUTION_FAILED",
            Self::TooManyRedirects => "TOO_MANY_REDIRECTS",
            Self::RedirectBlocked => "REDIRECT_BLOCKED",
            Self::Timeout => "TIMEOUT",
            Self::SecretResolutionFailed => "SECRET_RESOLUTION_FAILED",
            Self::SecretResolutionUnavailable => "SECRET_RESOLUTION_UNAVAILABLE",
            Self::ConnectSecretBrokerUnsupported => "CONNECT_SECRET_BROKER_UNSUPPORTED",
            Self::InvalidConfig => "INVALID_CONFIG",
            Self::RequestFailed => "REQUEST_FAILED",
            Self::PaginationError => "PAGINATION_ERROR",
            Self::IdempotencyWindowExceeded => "IDEMPOTENCY_WINDOW_EXCEEDED",
        }
    }
}

impl From<reqwest::Error> for HttpError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else {
            Self::RequestFailed
        }
    }
}
