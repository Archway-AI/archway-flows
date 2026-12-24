use std::{sync::Arc, time::Duration};

use flows_http::{
    DnsResolver, HttpClient, HttpClientConfig, HttpError, SecretResolver, SsrfPolicy,
};

#[derive(Clone, Default)]
pub struct OutboundHttp {
    ssrf: SsrfPolicy,
    dns: Option<Arc<dyn DnsResolver>>,
    secrets: Option<Arc<dyn SecretResolver>>,
}

impl OutboundHttp {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_ssrf_policy(mut self, ssrf: SsrfPolicy) -> Self {
        self.ssrf = ssrf;
        self
    }

    pub fn with_dns_resolver(mut self, dns: Arc<dyn DnsResolver>) -> Self {
        self.dns = Some(dns);
        self
    }

    pub fn with_secret_resolver(mut self, secrets: Arc<dyn SecretResolver>) -> Self {
        self.secrets = Some(secrets);
        self
    }

    pub fn has_secret_resolver(&self) -> bool {
        self.secrets.is_some()
    }

    pub fn client(
        &self,
        max_response_bytes: usize,
        timeout: Duration,
    ) -> Result<HttpClient, HttpError> {
        let timeout_ms = u64::try_from(timeout.as_millis())
            .map_err(|_| HttpError::InvalidConfig)?
            .clamp(1, 60_000);
        let mut ssrf = self.ssrf.clone();
        ssrf.max_redirects = 0;
        let mut client = HttpClient::new(HttpClientConfig {
            ssrf,
            timeout_ms,
            max_total_ms: timeout_ms,
            max_response_bytes,
            max_retries: 0,
            max_pages: 1,
            max_total_bytes: max_response_bytes,
            ..HttpClientConfig::default()
        })?;
        if let Some(dns) = &self.dns {
            client = client.with_dns_resolver(dns.clone());
        }
        if let Some(secrets) = &self.secrets {
            client = client.with_secret_resolver(secrets.clone());
        }
        Ok(client)
    }
}
