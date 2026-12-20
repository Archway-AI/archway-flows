use std::collections::BTreeSet;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use async_trait::async_trait;
use url::{Host, Url};

use crate::HttpError;

pub fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    matches!(
        ip.octets(),
        [0 | 10 | 127 | 224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

pub fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    match ip.segments() {
        [0, 0, 0, 0, 0, 0xffff, hi, lo] | [0, 0, 0, 0, 0xffff, 0, hi, lo] => {
            let [a, b] = hi.to_be_bytes();
            let [c, d] = lo.to_be_bytes();
            is_private_ipv4(Ipv4Addr::new(a, b, c, d))
        }
        [0, 0, 0, 0, 0, 0, ..]
        | [0x64, 0xff9b, 0, 0, 0, 0, ..]
        | [0x64, 0xff9b, 1, ..]
        | [0x100, 0, 0, 0, ..]
        | [0x2001, 0 | 0xdb8, ..]
        | [0x2002 | 0xfc00..=0xfdff | 0xfe80..=0xffff, ..] => true,
        _ => false,
    }
}

pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_private_ipv4(ip),
        IpAddr::V6(ip) => is_private_ipv6(ip),
    }
}

pub fn is_blocked_hostname(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return is_private_ip(ip);
    }
    match Host::parse(host) {
        Ok(Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            matches!(
                name,
                "" | "localhost"
                    | "metadata"
                    | "metadata.google.internal"
                    | "metadata.goog"
                    | "instance-data"
            ) || [
                ".local",
                ".lan",
                ".corp",
                ".intranet",
                ".internal",
                ".localdomain",
                ".localhost",
                ".home.arpa",
            ]
            .iter()
            .any(|suffix| name.ends_with(suffix))
        }
        Ok(Host::Ipv4(ip)) => is_private_ipv4(ip),
        Ok(Host::Ipv6(ip)) => is_private_ipv6(ip),
        Err(_) => true,
    }
}

#[derive(Debug, Clone)]
pub struct SsrfPolicy {
    pub allow_insecure_http_for_test: bool,
    pub allowed_test_addrs: BTreeSet<SocketAddr>,
    pub max_redirects: usize,
}

impl Default for SsrfPolicy {
    fn default() -> Self {
        Self {
            allow_insecure_http_for_test: false,
            allowed_test_addrs: BTreeSet::new(),
            max_redirects: 5,
        }
    }
}

#[async_trait]
pub trait DnsResolver: Send + Sync {
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError>;
}

#[derive(Debug, Default)]
pub struct SystemDnsResolver;

#[async_trait]
impl DnsResolver for SystemDnsResolver {
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
        let addrs = tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| HttpError::DnsResolutionFailed)?;
        Ok(addrs.collect())
    }
}

pub struct ValidatedTarget {
    pub url: Url,
    pub host: String,
    pub port: u16,
    pub pinned_addrs: Vec<SocketAddr>,
}

impl fmt::Debug for ValidatedTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ValidatedTarget")
            .field("address_count", &self.pinned_addrs.len())
            .finish_non_exhaustive()
    }
}

pub async fn validate_and_resolve_url(
    raw_url: &str,
    policy: &SsrfPolicy,
    resolver: &dyn DnsResolver,
) -> Result<ValidatedTarget, HttpError> {
    let url = Url::parse(raw_url).map_err(|_| HttpError::InvalidUrl)?;
    let allowed_scheme =
        url.scheme() == "https" || (policy.allow_insecure_http_for_test && url.scheme() == "http");
    if !allowed_scheme || !url.username().is_empty() || url.password().is_some() {
        return Err(HttpError::SsrfBlocked);
    }
    let host = url.host_str().ok_or(HttpError::InvalidUrl)?.to_owned();
    if is_blocked_hostname(&host) {
        return Err(HttpError::SsrfBlocked);
    }
    let port = url
        .port_or_known_default()
        .filter(|p| *p != 0)
        .ok_or(HttpError::InvalidUrl)?;
    let pinned_addrs = match url.host().ok_or(HttpError::InvalidUrl)? {
        Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
        Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
        Host::Domain(name) => resolver.resolve(name, port).await?,
    };
    if pinned_addrs.is_empty() {
        return Err(HttpError::DnsResolutionFailed);
    }
    for addr in &pinned_addrs {
        // An explicit URL port overrides the port in reqwest's DNS pin.
        let test_addr = policy.allowed_test_addrs.contains(addr)
            && addr.port() != 0
            && url.port().is_none_or(|p| p == addr.port());
        if !test_addr && is_private_ip(addr.ip()) {
            return Err(HttpError::SsrfBlocked);
        }
    }
    Ok(ValidatedTarget {
        url,
        host,
        port,
        pinned_addrs,
    })
}

pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host() == b.host()
        && a.port_or_known_default() == b.port_or_known_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FixedDns(SocketAddr);

    #[async_trait]
    impl DnsResolver for FixedDns {
        async fn resolve(&self, _: &str, _: u16) -> Result<Vec<SocketAddr>, HttpError> {
            Ok(vec![self.0])
        }
    }

    #[tokio::test]
    async fn test_address_exception_is_bound_to_the_dns_socket() {
        let addr = SocketAddr::from(([127, 0, 0, 1], 8080));
        let dns = FixedDns(addr);
        let policy = SsrfPolicy {
            allowed_test_addrs: BTreeSet::from([addr]),
            ..SsrfPolicy::default()
        };
        for (url, expected_host) in [
            ("https://example.test.:8080", "example.test."),
            ("https://bücher.test:8080", "xn--bcher-kva.test"),
        ] {
            let target = validate_and_resolve_url(url, &policy, &dns).await.unwrap();
            assert_eq!(target.host, expected_host);
            assert_eq!(target.host, target.url.host_str().unwrap());
            assert_eq!(target.pinned_addrs, [addr]);
        }
        for url in ["https://example.test:8081", "https://127.0.0.1:8080"] {
            assert!(matches!(
                validate_and_resolve_url(url, &policy, &dns).await,
                Err(HttpError::SsrfBlocked)
            ));
        }
    }

    #[tokio::test]
    async fn public_literals_bypass_dns_and_debug_hides_url() {
        let dns = FixedDns(SocketAddr::from(([127, 0, 0, 1], 443)));
        let target = validate_and_resolve_url(
            "https://[2606:4700:4700::1111]/?cursor=opaque",
            &SsrfPolicy::default(),
            &dns,
        )
        .await
        .unwrap();
        assert_eq!(
            target.pinned_addrs,
            ["[2606:4700:4700::1111]:443".parse::<SocketAddr>().unwrap()]
        );
        assert!(!format!("{target:?}").contains("opaque"));
    }

    #[test]
    fn ipv4_boundaries() {
        for ip in [
            "0.255.255.255",
            "10.255.255.255",
            "100.64.0.0",
            "100.127.255.255",
            "127.255.255.255",
            "169.254.255.255",
            "172.16.0.0",
            "172.31.255.255",
            "192.0.0.255",
            "192.0.2.255",
            "192.168.255.255",
            "198.18.0.0",
            "198.19.255.255",
            "198.51.100.255",
            "203.0.113.255",
            "224.0.0.0",
            "255.255.255.255",
        ] {
            assert!(is_private_ipv4(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "1.1.1.1",
            "100.63.255.255",
            "100.128.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.0.1.1",
            "198.17.255.255",
            "198.20.0.0",
            "223.255.255.255",
        ] {
            assert!(!is_private_ipv4(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn ipv6_prefixes_and_embedded_ipv4() {
        for ip in [
            "::",
            "::1",
            "::8.8.8.8",
            "::ffff:7f00:1",
            "::ffff:0:169.254.169.254",
            "64:ff9b::8.8.8.8",
            "64:ff9b:1:ffff::1",
            "100::ffff:0:0:1",
            "2001:0:ffff::",
            "2001:db8:ffff::",
            "2002:ffff::",
            "fc00::",
            "fdff:ffff::",
            "fe80::",
            "febf:ffff::",
            "ff00::",
            "ffff::",
        ] {
            assert!(is_private_ipv6(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "::ffff:8.8.8.8",
            "::ffff:0:8.8.8.8",
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
        ] {
            assert!(!is_private_ipv6(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn normalizes_hostnames_before_classifying() {
        for host in [
            "",
            "...",
            "MeTaDaTa.",
            "a.HOME.ARPA..",
            "0x7f000001",
            "::1",
            "[::1]",
            "[127.0.0.1]",
        ] {
            assert!(is_blocked_hostname(host), "{host}");
        }
        for host in [
            "public.example.",
            "notlocalhost",
            "8.8.8.8",
            "[2606:4700:4700::1111]",
        ] {
            assert!(!is_blocked_hostname(host), "{host}");
        }
    }
}
