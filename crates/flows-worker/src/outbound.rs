use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use flows_http::{
    DnsResolver, HttpClient, HttpClientConfig, HttpError, SecretResolver, SsrfPolicy,
    SystemDnsResolver, is_private_ip,
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

pub(crate) fn ip_permitted(ip: IpAddr, allow_loopback: bool) -> bool {
    (allow_loopback && is_loopback(ip)) || !is_private_ip(ip)
}

pub(crate) struct GuardedDns {
    inner: Arc<dyn DnsResolver>,
    allow_loopback: bool,
}

impl GuardedDns {
    pub(crate) fn new(allow_loopback: bool) -> Self {
        Self::with_resolver(Arc::new(SystemDnsResolver), allow_loopback)
    }

    pub(crate) fn with_resolver(inner: Arc<dyn DnsResolver>, allow_loopback: bool) -> Self {
        Self {
            inner,
            allow_loopback,
        }
    }
}

impl Resolve for GuardedDns {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        let inner = self.inner.clone();
        let allow_loopback = self.allow_loopback;
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = inner.resolve(&host, 0).await?;
            if addrs.is_empty() {
                return Err(HttpError::DnsResolutionFailed.into());
            }
            if addrs
                .iter()
                .any(|addr| !ip_permitted(addr.ip(), allow_loopback))
            {
                return Err(HttpError::SsrfBlocked.into());
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

pub(crate) fn guarded_client_builder(allow_loopback: bool) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .dns_resolver(Arc::new(GuardedDns::new(allow_loopback)))
}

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
        self.client_with_redirects(max_response_bytes, timeout, 0)
    }

    pub fn client_with_redirects(
        &self,
        max_response_bytes: usize,
        timeout: Duration,
        max_redirects: u8,
    ) -> Result<HttpClient, HttpError> {
        let timeout_ms = u64::try_from(timeout.as_millis())
            .map_err(|_| HttpError::InvalidConfig)?
            .clamp(1, 60_000);
        let mut ssrf = self.ssrf.clone();
        ssrf.max_redirects = usize::from(max_redirects.min(5));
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

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use axum::{Router, routing::get};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Rebind(IpAddr);

    #[async_trait]
    impl DnsResolver for Rebind {
        async fn resolve(&self, _host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
            Ok(vec![SocketAddr::new(self.0, port)])
        }
    }

    async fn target() -> (SocketAddr, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let app = Router::new().route(
            "/",
            get(move || {
                let seen = seen.clone();
                async move {
                    seen.fetch_add(1, Ordering::SeqCst);
                    "ok"
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        (addr, hits)
    }

    async fn fetch_via(rebound: IpAddr, allow_loopback: bool, port: u16) -> Result<(), ()> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(GuardedDns::with_resolver(
                Arc::new(Rebind(rebound)),
                allow_loopback,
            )))
            .build()
            .unwrap();
        client
            .get(format!("http://rebind.example:{port}/"))
            .send()
            .await
            .map(|_| ())
            .map_err(|_| ())
    }

    #[tokio::test]
    async fn rebinding_to_internal_addresses_is_blocked_at_connect_time() {
        let (addr, hits) = target().await;
        for ip in [
            "169.254.169.254",
            "127.0.0.1",
            "10.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "fd00::1",
        ] {
            let ip: IpAddr = ip.parse().unwrap();
            assert!(fetch_via(ip, false, addr.port()).await.is_err(), "{ip}");
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn loopback_is_reachable_only_with_the_dev_flag() {
        let (addr, hits) = target().await;
        let loopback: IpAddr = "127.0.0.1".parse().unwrap();
        assert!(fetch_via(loopback, false, addr.port()).await.is_err());
        assert!(fetch_via(loopback, true, addr.port()).await.is_ok());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let metadata: IpAddr = "169.254.169.254".parse().unwrap();
        assert!(fetch_via(metadata, true, addr.port()).await.is_err());
    }

    #[test]
    fn public_addresses_pass_the_guard() {
        assert!(ip_permitted("93.184.216.34".parse().unwrap(), false));
        assert!(!ip_permitted("100.64.0.1".parse().unwrap(), true));
        assert!(!ip_permitted("224.0.0.1".parse().unwrap(), true));
    }
}
