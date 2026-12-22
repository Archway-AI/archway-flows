//! Scan keys as well as values. No matched text is copied into diagnostics.
use crate::expr::parse_expr;
use serde_json::Value;

const KEY_PREFIXES: &[&str] = &[
    "sk_live_", "sk_test_", "pk_live_", "pk_test_", "rk_live_", "rk_test_", "aw_live_", "aw_test_",
    "al_live_", "al_test_", "arch_sk_", "shpat_", "shpca_", "shpss_", "ctk_",
];

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn token(b: u8) -> bool {
    word(b) || b == b'-'
}

fn upper_digit(b: u8) -> bool {
    b.is_ascii_uppercase() || b.is_ascii_digit()
}

fn minimum(s: &str, len: usize, allowed: fn(u8) -> bool) -> bool {
    s.as_bytes()
        .get(..len)
        .is_some_and(|v| v.iter().copied().all(allowed))
}

fn boundary(s: &str, len: usize) -> bool {
    s.as_bytes().get(len).is_none_or(|&b| !word(b))
}

fn alphanumeric_key(s: &str, min: usize) -> bool {
    let len = s.bytes().take_while(u8::is_ascii_alphanumeric).count();
    len >= min && boundary(s, len)
}

fn vendor_key(s: &str) -> bool {
    if KEY_PREFIXES.iter().any(|p| {
        s.strip_prefix(p)
            .is_some_and(|tail| minimum(tail, 16, token))
    }) {
        return true;
    }
    if let Some(tail) = s.strip_prefix("sk-") {
        let key = tail
            .strip_prefix("proj-")
            .or_else(|| tail.strip_prefix("svcacct-"))
            .or_else(|| {
                tail.strip_prefix("ant-api")?
                    .trim_start_matches(|c: char| c.is_ascii_digit())
                    .strip_prefix('-')
            })
            .unwrap_or(tail);
        return minimum(key, 20, token);
    }
    if let Some(tail) = s.strip_prefix("klaviyo_") {
        return ["sk_", "pk_", "live_", "test_"].iter().any(|p| {
            tail.strip_prefix(p)
                .is_some_and(|key| alphanumeric_key(key, 16))
        }) || alphanumeric_key(tail, 24);
    }
    if let Some(tail) = s.strip_prefix("mcp_") {
        return alphanumeric_key(tail, 20);
    }
    if let Some(tail) = s.strip_prefix("whsec_") {
        return minimum(tail, 16, |b| token(b) || matches!(b, b'+' | b'/' | b'='));
    }
    if let Some(tail) = s.strip_prefix("github_pat_") {
        return minimum(tail, 22, word);
    }
    match s.as_bytes() {
        [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => minimum(&s[4..], 20, word),
        [b'x', b'o', b'x', b'b' | b'a' | b'p' | b'r' | b's', b'-', ..] => {
            let tail = &s[5..];
            let len = tail
                .bytes()
                .take_while(|&b| b.is_ascii_alphanumeric() || b == b'-')
                .count();
            len >= 16 && boundary(tail, len)
        }
        _ if s.starts_with("AKIA") || s.starts_with("ASIA") => {
            minimum(&s[4..], 16, upper_digit) && boundary(s, 20)
        }
        _ if s.starts_with("AIza") => minimum(&s[4..], 35, token) && boundary(s, 39),
        [b'h' | b'H', ..] => slack_hook(s),
        _ => false,
    }
}

fn signed_token(s: &str) -> bool {
    let mut segments = s.split('.').peekable();
    let mut prev = segments.next().unwrap();
    while let Some(body) = segments.next() {
        let header = prev
            .rsplit(|c: char| !c.is_ascii() || !token(c as u8))
            .next()
            .unwrap();
        prev = body;
        let len = body.bytes().take_while(|&b| token(b)).count();
        if len < 6 {
            continue;
        }
        let signature = len == body.len() && segments.peek().is_some_and(|s| minimum(s, 6, token));
        if signature && (header == "war_v1" || header.ends_with("-war_v1")) {
            return true;
        }
        if let Some(tail) = header
            .strip_prefix("eyJ")
            .or_else(|| header.split_once("-eyJ").map(|(_, tail)| tail))
            && ((tail.len() >= 6 && signature) || (tail.len() >= 8 && len >= 8))
        {
            return true;
        }
    }
    false
}

fn private_key(s: &str) -> bool {
    let mut sections = s.split("-----").skip(1).peekable();
    while let Some(header) = sections.next() {
        if sections.peek().is_none() || header.contains(['\n', '\r']) {
            continue;
        }
        let mut words = header.split_ascii_whitespace();
        if !words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("begin"))
        {
            continue;
        }
        let mut last = words.next_back();
        if last.is_some_and(|word| word.eq_ignore_ascii_case("block")) {
            last = words.next_back();
        }
        if last.is_some_and(|word| word.eq_ignore_ascii_case("key"))
            && words
                .next_back()
                .is_some_and(|word| word.eq_ignore_ascii_case("private"))
        {
            return true;
        }
    }
    false
}

fn strip_ascii_prefix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let (head, tail) = s.split_at_checked(prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then_some(tail)
}

fn slack_hook(s: &str) -> bool {
    let Some(path) = strip_ascii_prefix(s, "https://hooks.slack.com")
        .and_then(|s| s.strip_prefix("/services/T"))
    else {
        return false;
    };
    let Some((team, rest)) = path.split_once('/') else {
        return false;
    };
    let Some((bot, key)) = rest.strip_prefix('B').and_then(|s| s.split_once('/')) else {
        return false;
    };
    !team.is_empty()
        && team.bytes().all(upper_digit)
        && !bot.is_empty()
        && bot.bytes().all(upper_digit)
        && alphanumeric_key(key, 1)
}

fn credential_url(s: &str) -> bool {
    let Some(rest) = ["https://", "http://", "postgres://", "postgresql://"]
        .iter()
        .find_map(|scheme| strip_ascii_prefix(s, scheme))
    else {
        return false;
    };
    let separator = |c: char| c.is_whitespace() || matches!(c, '/' | '@' | '?' | '#');
    let Some(i) = rest.find(|c| c == ':' || separator(c)) else {
        return false;
    };
    let Some(password) = rest[i..].strip_prefix(':') else {
        return false;
    };
    i > 0
        && password
            .find(separator)
            .is_some_and(|j| j > 0 && password.as_bytes()[j] == b'@')
}

fn authorization(s: &str) -> bool {
    let header = strip_ascii_prefix(s, "authorization").and_then(|tail| {
        tail.trim_start()
            .strip_prefix([':', '='])
            .map(str::trim_start)
    });
    let value = header.unwrap_or(s);
    let Some(rest) = strip_ascii_prefix(value, "bearer")
        .or_else(|| strip_ascii_prefix(value, "basic"))
        .filter(|tail| tail.starts_with(char::is_whitespace))
    else {
        return false;
    };
    let rest = rest.trim_start();
    if header.is_some() {
        return !rest.is_empty();
    }
    let len = rest
        .bytes()
        .take_while(|&b| token(b) || matches!(b, b'+' | b'/' | b'=' | b'.' | b'~'))
        .count();
    let token = rest[..len].trim_end_matches('.').as_bytes();
    if token.len() < 8 {
        return false;
    }
    let plain_word = token.iter().all(u8::is_ascii_uppercase)
        || (token[0].is_ascii_alphabetic() && token[1..].iter().all(u8::is_ascii_lowercase));
    token.len() >= 24 || !plain_word
}

pub fn contains_secret(s: &str) -> bool {
    if (s.contains('.') && signed_token(s)) || (s.contains("-----") && private_key(s)) {
        return true;
    }
    let bytes = s.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if !b.is_ascii_alphabetic() {
            continue;
        }
        let rest = &s[i..];
        let boundary = i == 0 || !word(bytes[i - 1]);
        if boundary && vendor_key(rest) {
            return true;
        }
        if matches!(b, b'h' | b'H' | b'p' | b'P') && credential_url(rest) {
            return true;
        }
        if (matches!(b, b'a' | b'A') || (boundary && matches!(b, b'b' | b'B')))
            && authorization(rest)
        {
            return true;
        }
    }
    false
}

fn sensitive(key: &str) -> bool {
    let key = key.replace(['-', '_'], "").to_ascii_lowercase();
    !key.ends_with("secretref")
        && [
            "authorization",
            "password",
            "passwd",
            "passphrase",
            "secret",
            "token",
            "apikey",
            "privatekey",
            "cookie",
        ]
        .iter()
        .any(|suffix| key.ends_with(suffix))
}

fn valid_ref(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let Some((scheme, path)) = s.split_once(':') else {
        return false;
    };
    matches!(scheme, "env" | "custody" | "connect" | "vault" | "secret")
        && (2..=161).contains(&path.len())
        && path.as_bytes()[0].is_ascii_alphabetic()
        && path.bytes().all(|b| token(b) || matches!(b, b'.' | b'/'))
        && !path.contains("..")
        && !contains_secret(s)
        && !contains_secret(path)
}

fn split_secret(mut source: &str) -> bool {
    if !source.contains("concat") && !source.contains('+') {
        return false;
    }
    let mut folded = String::new();
    let mut calls = Vec::new();
    while let Some(c) = source.chars().next() {
        let start = source;
        source = &source[c.len_utf8()..];
        match c {
            '\'' | '"' => {
                let mut chars = source.chars();
                while let Some(ch) = chars.next() {
                    if ch == c {
                        break;
                    }
                    if ch == '\\' {
                        if let Some(escaped) = chars.next() {
                            folded.push(match escaped {
                                'n' => '\n',
                                'r' => '\r',
                                't' => '\t',
                                other => other,
                            });
                        }
                    } else {
                        folded.push(ch);
                    }
                }
                source = chars.as_str();
            }
            '+' => {}
            ',' if calls.last() == Some(&true) => {}
            ')' if calls.pop() == Some(true) => {}
            ',' | ')' | '(' => folded.push(' '),
            _ if c.is_whitespace() => {}
            _ => {
                let end = source
                    .find(|ch: char| {
                        ch.is_whitespace() || matches!(ch, '(' | ')' | ',' | '+' | '\'' | '"')
                    })
                    .unwrap_or(source.len());
                let word = &start[..c.len_utf8() + end];
                source = source[end..].trim_start();
                if let Some(args) = source.strip_prefix('(') {
                    let concat = word == "concat";
                    calls.push(concat);
                    source = args;
                    if !concat {
                        folded.push(' ');
                    }
                } else if word == "trigger"
                    || ["trigger.", "steps.", "loop.", "vars."]
                        .iter()
                        .any(|prefix| word.starts_with(prefix))
                {
                    folded.push(' ');
                } else {
                    folded.push_str(word);
                }
            }
        }
    }
    contains_secret(&folded)
}

pub fn inspect(raw: &Value) -> Result<(), &'static str> {
    #[derive(Clone, Copy)]
    enum Location {
        Other,
        Graph,
        Trigger,
        PollSource,
        Nodes,
        Node,
        HttpHeaders,
        HttpHeader,
    }
    let mut stack = vec![(raw, 0, false, Location::Graph)];
    while let Some((v, depth, protected, location)) = stack.pop() {
        if depth >= 127 && (v.is_array() || v.is_object()) {
            return Err("JSON_DEPTH");
        }
        match v {
            Value::String(s) if protected || contains_secret(s) => return Err("RAW_SECRET"),
            Value::Object(map) => {
                if let Some(reference) = map.get("$secretRef") {
                    let prefixed = matches!(location, Location::HttpHeader)
                        && map.len() == 2
                        && matches!(
                            map.get("prefix").and_then(Value::as_str),
                            Some("Bearer " | "Basic " | "Token " | "Bot " | "ApiKey " | "SSWS ")
                        );
                    if !valid_ref(reference) || !(map.len() == 1 || prefixed) {
                        return Err("INVALID_SECRET_REF");
                    }
                    continue;
                }
                if map.len() == 1
                    && let Some(Value::String(source)) = map.get("$expr")
                {
                    if contains_secret(source)
                        || split_secret(source)
                        || (protected
                            && parse_expr(source).map_err(|_| "RAW_SECRET")?.has_literal())
                    {
                        return Err("RAW_SECRET");
                    }
                    continue;
                }
                let node_type = match location {
                    Location::Node | Location::Trigger => map.get("type").and_then(Value::as_str),
                    Location::PollSource => map.get("kind").and_then(Value::as_str),
                    _ => None,
                };
                for (key, item) in map {
                    if contains_secret(key) {
                        return Err("RAW_SECRET");
                    }
                    if key == "$expr"
                        && let Value::String(source) = item
                        && (contains_secret(source) || split_secret(source))
                    {
                        return Err("RAW_SECRET");
                    }
                    let next = match (location, key.as_str(), node_type) {
                        (Location::Graph, "trigger", _) => Location::Trigger,
                        (Location::Trigger, "source", Some("poll")) => Location::PollSource,
                        (Location::Graph, "nodes", _) => Location::Nodes,
                        (_, "body", Some("for_each")) if item.is_array() => Location::Nodes,
                        (_, "body", Some("for_each")) | (_, "definition", Some("subflow")) => {
                            Location::Graph
                        }
                        (
                            Location::Node | Location::PollSource,
                            "headers",
                            Some("http_request"),
                        ) => Location::HttpHeaders,
                        (Location::HttpHeaders, _, _) => Location::HttpHeader,
                        _ => Location::Other,
                    };
                    stack.push((item, depth + 1, sensitive(key), next));
                }
            }
            Value::Array(items) => {
                let next = match location {
                    Location::Nodes => Location::Node,
                    _ => Location::Other,
                };
                stack.extend(items.iter().map(|item| (item, depth + 1, protected, next)));
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prefixed_references_only_belong_to_http_headers_in_node_lists() {
        let auth = json!({"$secretRef":"vault:shop/key","prefix":"Bearer "});
        let http = json!({"id":"get","type":"http_request","headers":{"Authorization":auth}});
        let graph = json!({"nodes":[http]});
        for node in [
            http.clone(),
            json!({"type":"for_each","body":[http]}),
            json!({"type":"for_each","body":graph}),
            json!({"type":"subflow","definition":graph}),
            json!({"type":"subflow","definition":{"nodes":[{"type":"for_each","body":graph}]}}),
        ] {
            assert_eq!(inspect(&json!({"nodes":[node]})), Ok(()));
        }
        for invalid in [
            http.clone(),
            json!({"vars":graph}),
            json!({"nodes":[{"type":"connect_tool","args":http}]}),
            json!({"nodes":[{"type":"connect_tool","args":graph}]}),
            json!({"nodes":[{"type":"noop","body":[http],"definition":graph}]}),
            json!({"nodes":[{"type":"http_request","body":http}]}),
            json!({"nodes":[{"type":"http_request","headers":{"X":{"nested":auth}}}]}),
        ] {
            assert_eq!(inspect(&invalid), Err("INVALID_SECRET_REF"));
        }
        assert_eq!(
            inspect(&json!({
                "trigger": {
                    "type": "poll",
                    "source": {"kind": "http_request", "headers": {"Authorization": auth}}
                }
            })),
            Ok(())
        );
        for invalid_poll in [
            json!({"trigger": {"type": "webhook", "source": {"kind": "http_request", "headers": {"Authorization": auth}}}}),
            json!({"trigger": {"type": "poll", "source": {"kind": "connect_tool", "headers": {"Authorization": auth}}}}),
            json!({"trigger": {"type": "poll", "source": {"kind": "http_request", "headers": {"X": {"nested": auth}}}}}),
        ] {
            assert_eq!(inspect(&invalid_poll), Err("INVALID_SECRET_REF"));
        }
    }

    #[test]
    fn prefixed_references_allow_only_complete_auth_schemes() {
        let check = |prefix: &str| {
            inspect(&json!({"nodes":[{"type":"http_request","headers":{
                "Authorization":{"$secretRef":"env:SHOP_API","prefix":prefix}
            }}]}))
        };
        for prefix in ["Bearer ", "Basic ", "Token ", "Bot ", "ApiKey ", "SSWS "] {
            assert_eq!(check(prefix), Ok(()));
        }
        for prefix in [
            "",
            "Bearer",
            "Bearer  ",
            "bearer ",
            "Bot \t",
            "Basic \0",
            "Token \r\n",
            "SSWS \u{7f}",
            "Bearer abc",
            "ApiKey fragment",
            "sk_live_",
        ] {
            assert_eq!(check(prefix), Err("INVALID_SECRET_REF"));
        }
    }

    #[test]
    fn prose_and_partial_tokens() {
        for text in [
            "A high-risk-international order.",
            "mcp_tool",
            "Authorization: Basic",
            "Bearer token",
            "Basic authentication.",
            "Basic Authentication",
            "NonBearer abcdefg1",
            "-----BEGIN CERTIFICATE-----",
            "-----BEGIN RSA PRIVATE\n KEY-----",
            "klaviyo_createEvent",
            "risk_test_rule",
            "mask_live_data",
            "steps.keyJson.output",
            "trigger.properties.surveyJson.score",
            "sk-learn-pipeline-v2",
            "war_v1.12345.1234567",
            "eyJ123456.12345.123456",
            "eyJ1234567.12345678",
            "_eyJ123456.123456.123456",
            "_war_v1.123456.123456",
            "https://hooks.slack.com/services/T/B123/X",
            "https://hooks.slack.com/services/T123/B123/X_",
            "_https://hooks.slack.com/services/T123/B123/X",
            "https://user:pwd?x@y",
            "https://user:pwd#x@y",
            "https://user:pwd/x@y",
            "https://user:pwd x@y",
            "https://user:@host",
            "postgres://:pass@host",
        ] {
            assert!(!contains_secret(text), "{text}");
        }
        for pattern in [
            "Authorization:",
            "eyJ",
            "eyJ-",
            "-----BEGIN",
            "https://hooks.slack.com/services/T",
        ] {
            assert!(!contains_secret(&pattern.repeat(50_000)));
        }
    }

    #[test]
    fn vendor_minima_and_word_boundaries() {
        for (prefix, min) in [
            ("sk_live_", 16),
            ("aw_test_", 16),
            ("arch_sk_", 16),
            ("shpss_", 16),
            ("ctk_", 16),
            ("sk-", 20),
            ("sk-proj-", 20),
            ("sk-svcacct-", 20),
            ("sk-ant-api-", 20),
            ("sk-ant-api03-", 20),
            ("klaviyo_", 24),
            ("klaviyo_sk_", 16),
            ("klaviyo_pk_", 16),
            ("klaviyo_live_", 16),
            ("klaviyo_test_", 16),
            ("whsec_", 16),
            ("mcp_", 20),
            ("xoxp-", 16),
            ("ghs_", 20),
            ("github_pat_", 22),
            ("AKIA", 16),
            ("ASIA", 16),
            ("AIza", 35),
        ] {
            let key = format!("{prefix}{}", "A".repeat(min));
            assert!(contains_secret(&format!("({key})")), "{prefix}");
            assert!(!contains_secret(&key[..key.len() - 1]), "{prefix}");
            assert!(!contains_secret(&format!("x{key}")), "{prefix}");
            assert!(!contains_secret(&format!("_{key}")), "{prefix}");
            if matches!(
                prefix,
                "AKIA" | "ASIA" | "AIza" | "mcp_" | "klaviyo_" | "xoxp-"
            ) {
                assert!(!contains_secret(&format!("{key}_")), "{prefix}");
            }
        }
        for text in [
            "war_v1.12345_.12345-",
            "eyJ123456.123456.123456",
            "eyJ12345678.12345678",
            "whsec_++//==--__ABCDEF",
            "sk_live_1234abcd-123456_",
            "xoxb-1111-2222-ABCDEF",
            "HTTpS://HoOkS.Slack.COM/services/T123/B1/abc8",
            "-----bEgiN   PGP\t PRIVATE    KEY bLoCK-----",
            "-----BEGIN  OPENSSH PRIVATE KEY-----",
            "HTTP://user:p:a:ss@host/path",
            "postgres://user:p@host",
            "POSTGRESQL://x:y@host",
            "Authorization = BeArEr x",
            "authorization\t:\tbasic x",
            "Bearer abcdefg1",
            "bAsIc aWQ6cHc=",
            "Basic dXNlcjpwYXNz",
            "Bearer AbcDEfghijkLmNop",
            "Bearer abcdefghijklmnopqrstuvwx",
        ] {
            assert!(contains_secret(text), "{text}");
        }
    }

    #[test]
    fn sensitive_keys_reject_literals_but_allow_dynamic_reads() {
        for key in [
            "Authorization",
            "db_password",
            "PASSWD",
            "pass-phrase",
            "clientSecret",
            "access_token",
            "X-API_KEY",
            "SSH_privateKey",
            "Set-Cookie",
        ] {
            for value in [
                json!("plain"),
                json!([[null, "plain"]]),
                json!({"$expr": "abc"}),
                json!({"$expr": "concat(Bearer , steps.a.output)"}),
                json!({"$expr": "concat('Bearer ', steps.a.output)"}),
                json!({"$expr": "coalesce(steps.a.output.token, str(42))"}),
            ] {
                assert_eq!(
                    inspect(&json!({ (key): value })),
                    Err("RAW_SECRET"),
                    "{key}"
                );
            }
            assert_eq!(
                inspect(&json!({(key): [
                    {"$secretRef":"connect:shop/primary"}, {"$expr":"steps.a.output.token"},
                    {"$expr":"coalesce(trigger.auth, vars.key)"}, true, null, 3
                ]})),
                Ok(()),
                "{key}"
            );
        }
        assert_eq!(
            inspect(&json!({
                "webhookSecretRef":"shop",
                "secret-ref":"shop",
                "my_secret_ref":"shop",
                "outputSchema":{"type":"object","properties":{"nextPageToken":{"type":"string"}}}
            })),
            Ok(())
        );
    }

    #[test]
    fn expressions_scan_split_literals_even_when_syntax_is_invalid() {
        for source in [
            "concat(sk_live_, 1234567890abcdef)",
            "concat('sk_', 'live_', '1234567890abcdef')",
            "concat(trigger.id, concat('sk_', 'live_'), '1234567890abcdef')",
            "concat('sk_live_', '1234567890abcdef', steps.a.output.token)",
            "'sk_live_' + '1234567890abcdef'",
            "sk_live_ + 1234567890abcdef",
            r#"concat("war_v1.", "abcdef.", "abcdef")"#,
        ] {
            assert_eq!(
                inspect(&json!({"$expr":source})),
                Err("RAW_SECRET"),
                "{source}"
            );
        }
        assert_eq!(
            inspect(&json!({"$expr":"concat('sk_live_', trigger.id, '1234567890abcdef')"})),
            Ok(())
        );
    }

    #[test]
    fn references_must_be_named_paths_without_embedded_tokens() {
        for bad in [
            "env:X",
            "secret:/foo",
            "secret:9foo",
            "vault:foo..bar",
            "vault:foo%2fbar",
            "env:abc\\def",
            "connect:shop/key?x",
            "secret:sk_live_1234567890abcdef",
            "env:AKIAIOSFODNN7EXAMPLE",
            "env:shop/sk_live_1234567890abcdef",
            &format!("env:{}", "a".repeat(162)),
        ] {
            assert_eq!(
                inspect(&json!({"$secretRef":bad})),
                Err("INVALID_SECRET_REF"),
                "{bad}"
            );
        }
        for valid in [
            "env:AB",
            "vault:shop_1/test.foo-bar",
            &format!("env:{}", "a".repeat(161)),
        ] {
            assert_eq!(inspect(&json!({"$secretRef":valid})), Ok(()));
        }
        for invalid in [
            json!({"$secretRef":5}),
            json!({"$secretRef":"env:AB", "other":true}),
            json!({"$secretRef":"env:AB", "prefix":"Bearer "}),
        ] {
            assert_eq!(inspect(&invalid), Err("INVALID_SECRET_REF"));
        }
    }
}
