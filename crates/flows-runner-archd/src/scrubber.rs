use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use flows_kernel::validate::secrets::contains_secret;
use std::collections::HashSet;
use std::fmt::Write;

pub(crate) const MIN_CREDENTIAL_BYTES: usize = 8;
const REDACTED: &str = "[REDACTED]";
const FALLBACK: &str = "[REDACTED_SECRET_OUTPUT]";

fn percent_encode(bytes: &[u8]) -> String {
    let mut encoded = String::new();
    for &byte in bytes {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").unwrap();
        }
    }
    encoded
}

#[derive(Default)]
pub(crate) struct Needles {
    windows: HashSet<[u8; MIN_CREDENTIAL_BYTES]>,
    prefixes: Vec<Vec<u8>>,
    short: Vec<Vec<u8>>,
}

impl Needles {
    pub(crate) fn new<'a>(secrets: impl IntoIterator<Item = &'a str>) -> Self {
        let mut needles = Self::default();
        for secret in secrets {
            let bytes = secret.as_bytes();
            for variant in [
                secret.to_owned(),
                STANDARD.encode(bytes),
                URL_SAFE_NO_PAD.encode(bytes),
                percent_encode(bytes),
                hex::encode(bytes),
                hex::encode_upper(bytes),
            ] {
                let value = variant.as_bytes();
                needles
                    .windows
                    .extend(value.array_windows::<MIN_CREDENTIAL_BYTES>().copied());
                needles
                    .prefixes
                    .push(value[..value.len().min(MIN_CREDENTIAL_BYTES - 1)].to_vec());
                // A warrant token can be shorter than an injected credential.
                if !value.is_empty() && value.len() < MIN_CREDENTIAL_BYTES {
                    needles.short.push(variant.into_bytes());
                }
            }
        }
        needles
    }

    // Matching overlapping windows covers whole values and fragments on either
    // stream, including splits inside a UTF-8 character, before lossy decoding.
    fn matches(
        &self,
        bytes: &[u8],
        truncated: bool,
    ) -> impl Iterator<Item = std::ops::Range<usize>> {
        (0..bytes.len()).filter_map(move |i| {
            let tail = &bytes[i..];
            if tail
                .first_chunk::<MIN_CREDENTIAL_BYTES>()
                .is_some_and(|key| self.windows.contains(key))
            {
                return Some(i..i + MIN_CREDENTIAL_BYTES);
            }
            if truncated
                && tail.len() < MIN_CREDENTIAL_BYTES
                && self.prefixes.iter().any(|prefix| prefix.starts_with(tail))
            {
                return Some(i..bytes.len());
            }
            self.short
                .iter()
                .filter(|s| tail.starts_with(s))
                .map(|s| i..i + s.len())
                .max_by_key(|r| r.end)
        })
    }

    pub(crate) fn scrub(&self, bytes: &[u8], mut truncated: bool, cap: usize) -> (String, bool) {
        let mut hidden = vec![false; bytes.len()];
        for range in self.matches(bytes, truncated) {
            hidden[range].fill(true);
        }
        // Scan original lines so a matching fragment cannot obscure a key header.
        let mut private_key = false;
        let mut offset = 0;
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            let text = String::from_utf8_lossy(line);
            if private_key || contains_secret(&text) {
                let upper = text.to_ascii_uppercase();
                private_key = if private_key {
                    !upper.contains("-----END ")
                } else {
                    upper.contains("-----") && upper.contains("BEGIN")
                };
                let keep_newline = !private_key && line.ends_with(b"\n");
                hidden[offset..offset + line.len() - usize::from(keep_newline)].fill(true);
            }
            offset += line.len();
        }

        let mut replaced = Vec::with_capacity(bytes.len());
        for (i, &byte) in bytes.iter().enumerate() {
            if !hidden[i] {
                replaced.push(byte);
            } else if i == 0 || !hidden[i - 1] {
                replaced.extend_from_slice(REDACTED.as_bytes());
            }
        }
        let mut clean = String::from_utf8_lossy(&replaced).into_owned();
        if clean.len() > cap {
            truncated = true;
            clean.truncate(clean.floor_char_boundary(cap));
        }
        // Clipping and replacement can create new matches.
        if contains_secret(&clean) || self.matches(clean.as_bytes(), false).next().is_some() {
            clean = FALLBACK[..cap.min(FALLBACK.len())].into();
            if self.matches(clean.as_bytes(), false).next().is_some() {
                clean.clear();
            }
        }
        (clean, truncated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_matches_and_middle_fragments_preserve_surrounding_output() {
        let needles = Needles::new(["key-abcdefgh", "abcdefgh-tail", "123"]);
        let input = b"ok key-abcdefgh-tail 123 done";
        assert_eq!(
            needles.scrub(input, false, 128),
            ("ok [REDACTED] [REDACTED] done".into(), false)
        );
        for truncated in [false, true] {
            assert_eq!(
                needles.scrub(b"-abcdefg ok bcdefgh-", truncated, 128),
                ("[REDACTED] ok [REDACTED]".into(), truncated)
            );
        }
    }

    #[test]
    fn matches_bytes_before_replacing_incomplete_utf8() {
        let credential = "1234567éabcdefgh";
        let needles = Needles::new([credential]);
        let bytes = credential.as_bytes();
        for part in [&bytes[..8], &bytes[8..]] {
            assert_eq!(needles.scrub(part, false, 128), (REDACTED.into(), false));
        }
        assert_eq!(
            needles.scrub(&bytes[..6], true, 128),
            (REDACTED.into(), true)
        );
    }

    #[test]
    fn matching_a_header_fragment_cannot_hide_a_private_key_from_the_scanner() {
        let needles = Needles::new(["overlap-PRIVATE KEY"]);
        let input = b"-----BEGIN PRIVATE KEY-----\nmaterial\n-----END PRIVATE KEY-----\nvisible";
        assert_eq!(
            needles.scrub(input, false, 128),
            ("[REDACTED]\nvisible".into(), false)
        );
    }
}
