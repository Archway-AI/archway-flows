use flows_kernel::validate::secrets::contains_secret;

const REDACTED: &str = "[REDACTED]";
const FALLBACK: &str = "[REDACTED_SECRET_OUTPUT]";

pub(crate) fn scrub(
    bytes: &[u8],
    mut truncated: bool,
    cap: usize,
    secrets: &[&str],
) -> (String, bool) {
    let text = String::from_utf8_lossy(bytes);
    let mut rest = text.as_ref();
    let mut replaced = String::new();
    // Longest first, in one pass. Never feed the replacement back through
    // another substitution (even a one-byte credential is valid).
    while !rest.is_empty() {
        if let Some(secret) = secrets.iter().find(|s| rest.starts_with(**s)) {
            replaced.push_str(REDACTED);
            rest = &rest[secret.len()..];
        } else if truncated && secrets.iter().any(|s| s.starts_with(rest)) {
            replaced.push_str(REDACTED);
            break;
        } else {
            let ch = rest.chars().next().unwrap();
            replaced.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    let mut clean = String::new();
    let mut private_key = false;
    for line in replaced.split_inclusive('\n') {
        if private_key {
            if line.to_ascii_uppercase().contains("-----END ") {
                private_key = false;
            }
            continue;
        }
        if contains_secret(line) {
            private_key = line.contains("-----") && line.to_ascii_uppercase().contains("BEGIN");
            clean.push_str(REDACTED);
            if line.ends_with('\n') {
                clean.push('\n');
            }
        } else {
            clean.push_str(line);
        }
    }
    if contains_secret(&clean) {
        clean = FALLBACK.into();
    }
    if clean.len() > cap {
        truncated = true;
        clean.truncate(clean.floor_char_boundary(cap));
    }
    // Clipping can itself create a new right-hand token boundary.
    if contains_secret(&clean) || secrets.iter().any(|s| clean.contains(s)) {
        clean = FALLBACK[..cap.min(FALLBACK.len())].into();
        if secrets.iter().any(|s| clean.contains(s)) {
            clean.clear();
        }
    }
    (clean, truncated)
}
