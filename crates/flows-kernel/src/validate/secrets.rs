//! Scan keys as well as values. No matched text is copied into diagnostics.
use serde_json::Value;

const PREFIXES: &[&str] = &[
    "sk_live_",
    "sk_test_",
    "pk_live_",
    "pk_test_",
    "rk_live_",
    "rk_test_",
    "shpat_",
    "shpca_",
    "shpss_",
    "whsec_",
    "aw_live_",
    "aw_test_",
    "al_live_",
    "al_test_",
    "arch_sk_",
    "klaviyo_",
    "xoxb-",
    "xoxa-",
    "xoxp-",
    "xoxr-",
    "xoxs-",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
];

fn token(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
}

fn authorization(value: &str) -> bool {
    // Compare only a fixed-width scheme. Searching for a word boundary on
    // each suffix of "Authorization:Authorization:..." would be quadratic.
    let value = value.trim_ascii_start();
    ["bearer", "basic"].iter().any(|scheme| {
        let Some((head, tail)) = value.split_at_checked(scheme.len()) else {
            return false;
        };
        head.eq_ignore_ascii_case(scheme)
            && tail.as_bytes().first().is_some_and(u8::is_ascii_whitespace)
            && !tail.trim_ascii_start().is_empty()
    })
}

fn contains_secret(s: &str) -> bool {
    if PREFIXES.iter().any(|prefix| s.contains(prefix)) {
        return true;
    }
    if s.split("-----BEGIN ").skip(1).any(|section| {
        section
            .lines()
            .next()
            .is_some_and(|line| line.contains("PRIVATE KEY-----"))
    }) {
        return true;
    }

    // Each split partitions the input into disjoint slices, even for a long
    // sequence of JWT-like prefixes without a dot.
    let mut chunks = s.split('.').peekable();
    while let Some(chunk) = chunks.next() {
        if chunks
            .peek()
            .is_some_and(|next| next.bytes().next().is_some_and(token))
        {
            let tail = chunk
                .rsplit(|c: char| !c.is_ascii() || !token(c as u8))
                .next()
                .unwrap_or("");
            if tail.contains("eyJ") {
                return true;
            }
        }
    }
    let mut parts = s.split('.');
    let mut prev = parts.next().unwrap_or("");
    let mut current = parts.next().unwrap_or("");
    for next in parts {
        if prev.ends_with("war_v1")
            && !current.is_empty()
            && current.bytes().all(token)
            && next.bytes().next().is_some_and(token)
        {
            return true;
        }
        prev = current;
        current = next;
    }

    // Only fixed-width comparisons inside this loop. Whitespace after an
    // Authorization header belongs to that occurrence alone.
    let bytes = s.as_bytes();
    for (i, ch) in s.char_indices() {
        let rest = &bytes[i..];
        match ch {
            's' if rest.starts_with(b"sk-")
                && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
                && rest
                    .get(3..15)
                    .is_some_and(|v| v.iter().copied().all(token)) =>
            {
                return true;
            }
            'm' if rest.starts_with(b"mcp_")
                && rest
                    .get(4..36)
                    .is_some_and(|v| v.iter().all(u8::is_ascii_hexdigit)) =>
            {
                return true;
            }
            'c' if rest.starts_with(b"ctk_")
                && rest
                    .get(4..68)
                    .is_some_and(|v| v.iter().all(u8::is_ascii_hexdigit)) =>
            {
                return true;
            }
            'A' if (rest.starts_with(b"AKIA") || rest.starts_with(b"ASIA"))
                && rest.get(4..20).is_some_and(|v| {
                    v.iter()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                }) =>
            {
                return true;
            }
            'A' | 'a'
                if rest
                    .get(..13)
                    .is_some_and(|v| v.eq_ignore_ascii_case(b"authorization")) =>
            {
                if let Some(header) = s[i + 13..].trim_start().strip_prefix(':')
                    && authorization(header)
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn valid_ref(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|s| s.split_once(':'))
        .is_some_and(|(scheme, path)| {
            matches!(scheme, "env" | "custody" | "connect" | "vault" | "secret")
                && !path.is_empty()
                && !path.chars().any(|c| c.is_control() || c.is_whitespace())
        })
}

pub(super) fn inspect(raw: &Value) -> Result<(), &'static str> {
    let mut stack = vec![(raw, 0)];
    while let Some((v, depth)) = stack.pop() {
        // Match the JSON decoder's recursion guard for programmatically
        // constructed Values before any recursive serde operation.
        if depth >= 127 && (v.is_array() || v.is_object()) {
            return Err("JSON_DEPTH");
        }
        match v {
            Value::String(s) if contains_secret(s) => return Err("RAW_SECRET"),
            Value::Object(map) => {
                if let Some(reference) = map.get("$secretRef")
                    && (map.len() != 1 || !valid_ref(reference))
                {
                    return Err("INVALID_SECRET_REF");
                }
                for (key, item) in map {
                    if contains_secret(key)
                        || (key.eq_ignore_ascii_case("authorization")
                            && item.as_str().is_some_and(authorization))
                    {
                        return Err("RAW_SECRET");
                    }
                    stack.push((item, depth + 1));
                }
            }
            Value::Array(items) => stack.extend(items.iter().map(|item| (item, depth + 1))),
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prose_and_partial_tokens() {
        for text in [
            "A high-risk-international order.",
            "mcp_tool",
            "Authorization: Basic",
            "Authorization:".repeat(50_000).as_str(),
            "eyJ".repeat(50_000).as_str(),
            "-----BEGIN CERTIFICATE-----",
        ] {
            assert!(!contains_secret(text));
        }
    }
}
