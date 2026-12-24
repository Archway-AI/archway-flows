use std::collections::HashSet;

use super::inflate::inflate;
use super::{FormatError, crc32};

const EOCD_SIG: u32 = 0x0605_4b50;
const EOCD_LEN: usize = 22;
const ZIP64_LOCATOR_SIG: u32 = 0x0706_4b50;
const CENTRAL_SIG: u32 = 0x0201_4b50;
const CENTRAL_LEN: usize = 46;
const LOCAL_SIG: u32 = 0x0403_4b50;
const LOCAL_LEN: usize = 30;
const MAX_COMMENT: usize = 0xFFFF;
const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_STRONG_ENCRYPTION: u16 = 0x0040;

#[derive(Debug, Clone, Copy)]
pub(crate) struct ZipLimits {
    pub(crate) max_entries: usize,
    pub(crate) max_entry_uncompressed_bytes: usize,
    pub(crate) max_total_uncompressed_bytes: usize,
    pub(crate) max_ratio: usize,
}

fn u16_at(data: &[u8], at: usize) -> Result<u16, FormatError> {
    let bytes = data.get(at..at.checked_add(2).ok_or(FormatError::Malformed)?);
    let bytes = bytes.ok_or(FormatError::Malformed)?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn u32_at(data: &[u8], at: usize) -> Result<u32, FormatError> {
    let bytes = data.get(at..at.checked_add(4).ok_or(FormatError::Malformed)?);
    let bytes = bytes.ok_or(FormatError::Malformed)?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn to_usize(value: u32) -> Result<usize, FormatError> {
    usize::try_from(value).map_err(|_| FormatError::LimitExceeded)
}

#[derive(Debug)]
struct ZipEntry {
    name: String,
    method: u16,
    crc: u32,
    compressed: usize,
    uncompressed: usize,
    local_offset: usize,
}

pub(super) struct ZipArchive<'a> {
    data: &'a [u8],
    entries: Vec<ZipEntry>,
    limits: ZipLimits,
    extracted: usize,
}

fn check_name(name: &str) -> Result<(), FormatError> {
    let absolute = name.starts_with('/')
        || name.as_bytes().get(1) == Some(&b':')
        || name.contains('\\')
        || name.contains('\0');
    if name.is_empty() || absolute || name.split('/').any(|part| part == "..") {
        return Err(FormatError::Forbidden);
    }
    Ok(())
}

fn find_eocd(data: &[u8]) -> Result<usize, FormatError> {
    let last = data
        .len()
        .checked_sub(EOCD_LEN)
        .ok_or(FormatError::Malformed)?;
    let first = last.saturating_sub(MAX_COMMENT);
    (first..=last)
        .rev()
        .find(|&at| {
            u32_at(data, at) == Ok(EOCD_SIG)
                && u16_at(data, at + 20)
                    .is_ok_and(|len| at + EOCD_LEN + usize::from(len) <= data.len())
        })
        .ok_or(FormatError::Malformed)
}

impl<'a> ZipArchive<'a> {
    pub(super) fn open(data: &'a [u8], limits: ZipLimits) -> Result<Self, FormatError> {
        let eocd = find_eocd(data)?;
        if eocd >= 20 && u32_at(data, eocd - 20) == Ok(ZIP64_LOCATOR_SIG) {
            return Err(FormatError::Forbidden);
        }
        let disk = u16_at(data, eocd + 4)?;
        let cd_disk = u16_at(data, eocd + 6)?;
        let disk_entries = u16_at(data, eocd + 8)?;
        let total_entries = u16_at(data, eocd + 10)?;
        let cd_size = u32_at(data, eocd + 12)?;
        let cd_offset = u32_at(data, eocd + 16)?;
        if total_entries == 0xFFFF || cd_size == 0xFFFF_FFFF || cd_offset == 0xFFFF_FFFF {
            return Err(FormatError::Forbidden);
        }
        if disk != 0 || cd_disk != 0 || disk_entries != total_entries {
            return Err(FormatError::Forbidden);
        }
        let count = usize::from(total_entries);
        if count > limits.max_entries {
            return Err(FormatError::LimitExceeded);
        }
        let cd_start = to_usize(cd_offset)?;
        let cd_end = cd_start
            .checked_add(to_usize(cd_size)?)
            .filter(|&end| end <= eocd)
            .ok_or(FormatError::Malformed)?;
        let mut entries = Vec::with_capacity(count);
        let mut names = HashSet::with_capacity(count);
        let mut declared_total: usize = 0;
        let mut at = cd_start;
        for _ in 0..count {
            if at.checked_add(CENTRAL_LEN).is_none_or(|end| end > cd_end)
                || u32_at(data, at)? != CENTRAL_SIG
            {
                return Err(FormatError::Malformed);
            }
            let flags = u16_at(data, at + 8)?;
            let method = u16_at(data, at + 10)?;
            let crc = u32_at(data, at + 16)?;
            let compressed = u32_at(data, at + 20)?;
            let uncompressed = u32_at(data, at + 24)?;
            let name_len = usize::from(u16_at(data, at + 28)?);
            let extra_len = usize::from(u16_at(data, at + 30)?);
            let comment_len = usize::from(u16_at(data, at + 32)?);
            let start_disk = u16_at(data, at + 34)?;
            let local_offset = u32_at(data, at + 42)?;
            if flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION) != 0 {
                return Err(FormatError::Forbidden);
            }
            if compressed == 0xFFFF_FFFF
                || uncompressed == 0xFFFF_FFFF
                || local_offset == 0xFFFF_FFFF
                || start_disk != 0
            {
                return Err(FormatError::Forbidden);
            }
            let name_start = at + CENTRAL_LEN;
            let name_end = name_start + name_len;
            let next = name_end + extra_len + comment_len;
            if next > cd_end {
                return Err(FormatError::Malformed);
            }
            let raw_name = data
                .get(name_start..name_end)
                .ok_or(FormatError::Malformed)?;
            let name = std::str::from_utf8(raw_name).map_err(|_| FormatError::Malformed)?;
            check_name(name)?;
            if !matches!(method, 0 | 8) {
                return Err(FormatError::Forbidden);
            }
            let compressed = to_usize(compressed)?;
            let uncompressed = to_usize(uncompressed)?;
            if uncompressed > limits.max_entry_uncompressed_bytes {
                return Err(FormatError::LimitExceeded);
            }
            declared_total = declared_total.saturating_add(uncompressed);
            if declared_total > limits.max_total_uncompressed_bytes {
                return Err(FormatError::LimitExceeded);
            }
            if uncompressed > compressed.max(1).saturating_mul(limits.max_ratio) {
                return Err(FormatError::LimitExceeded);
            }
            if !names.insert(name.to_owned()) {
                return Err(FormatError::Malformed);
            }
            entries.push(ZipEntry {
                name: name.to_owned(),
                method,
                crc,
                compressed,
                uncompressed,
                local_offset: to_usize(local_offset)?,
            });
            at = next;
        }
        Ok(Self {
            data,
            entries,
            limits,
            extracted: 0,
        })
    }

    pub(super) fn read(&mut self, name: &str) -> Result<Option<Vec<u8>>, FormatError> {
        let Some(entry) = self.entries.iter().find(|e| e.name == name) else {
            return Ok(None);
        };
        let local = entry.local_offset;
        if u32_at(self.data, local)? != LOCAL_SIG {
            return Err(FormatError::Malformed);
        }
        if u16_at(self.data, local + 6)? & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION) != 0 {
            return Err(FormatError::Forbidden);
        }
        let name_len = usize::from(u16_at(self.data, local + 26)?);
        let extra_len = usize::from(u16_at(self.data, local + 28)?);
        let start = local
            .checked_add(LOCAL_LEN + name_len + extra_len)
            .ok_or(FormatError::Malformed)?;
        let end = start
            .checked_add(entry.compressed)
            .ok_or(FormatError::Malformed)?;
        let payload = self.data.get(start..end).ok_or(FormatError::Malformed)?;
        let remaining = self
            .limits
            .max_total_uncompressed_bytes
            .saturating_sub(self.extracted);
        if entry.uncompressed > remaining {
            return Err(FormatError::LimitExceeded);
        }
        let out = match entry.method {
            0 => payload.to_vec(),
            8 => inflate(payload, entry.uncompressed)?,
            _ => return Err(FormatError::Forbidden),
        };
        if out.len() != entry.uncompressed || crc32(&out) != entry.crc {
            return Err(FormatError::Malformed);
        }
        self.extracted += out.len();
        Ok(Some(out))
    }
}

#[cfg(test)]
pub(super) mod test_support {
    use super::super::crc32;

    pub(crate) struct TestEntry {
        pub(crate) name: String,
        pub(crate) payload: Vec<u8>,
        pub(crate) method: u16,
        pub(crate) crc: u32,
        pub(crate) uncompressed: u32,
        pub(crate) flags: u16,
    }

    impl TestEntry {
        pub(crate) fn stored(name: &str, data: &[u8]) -> Self {
            Self {
                name: name.to_owned(),
                payload: data.to_vec(),
                method: 0,
                crc: crc32(data),
                uncompressed: data.len() as u32,
                flags: 0,
            }
        }
    }

    pub(crate) fn build_zip(entries: &[TestEntry]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for entry in entries {
            let offset = out.len() as u32;
            let name = entry.name.as_bytes();
            let header = |sig: u32, central_dir: bool| {
                let mut h = Vec::new();
                h.extend_from_slice(&sig.to_le_bytes());
                if central_dir {
                    h.extend_from_slice(&20u16.to_le_bytes());
                }
                h.extend_from_slice(&20u16.to_le_bytes());
                h.extend_from_slice(&entry.flags.to_le_bytes());
                h.extend_from_slice(&entry.method.to_le_bytes());
                h.extend_from_slice(&[0, 0, 0, 0]);
                h.extend_from_slice(&entry.crc.to_le_bytes());
                h.extend_from_slice(&(entry.payload.len() as u32).to_le_bytes());
                h.extend_from_slice(&entry.uncompressed.to_le_bytes());
                h.extend_from_slice(&(name.len() as u16).to_le_bytes());
                h.extend_from_slice(&0u16.to_le_bytes());
                if central_dir {
                    h.extend_from_slice(&0u16.to_le_bytes());
                    h.extend_from_slice(&0u16.to_le_bytes());
                    h.extend_from_slice(&0u16.to_le_bytes());
                    h.extend_from_slice(&0u32.to_le_bytes());
                    h.extend_from_slice(&offset.to_le_bytes());
                }
                h.extend_from_slice(name);
                h
            };
            out.extend(header(0x0403_4b50, false));
            out.extend_from_slice(&entry.payload);
            central.extend(header(0x0201_4b50, true));
        }
        let cd_offset = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&[0, 0, 0, 0]);
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::super::inflate::test_support::{raw_zero_bomb, stored_deflate};
    use super::test_support::{TestEntry, build_zip};
    use super::*;

    const LIMITS: ZipLimits = ZipLimits {
        max_entries: 10,
        max_entry_uncompressed_bytes: 100_000,
        max_total_uncompressed_bytes: 150_000,
        max_ratio: 100,
    };

    #[test]
    fn reads_stored_and_deflated_entries() {
        let mut deflated = TestEntry::stored("b.txt", b"deflated body");
        deflated.payload = stored_deflate(b"deflated body");
        deflated.method = 8;
        let zip = build_zip(&[TestEntry::stored("a.txt", b"stored body"), deflated]);
        let mut archive = ZipArchive::open(&zip, LIMITS).unwrap();
        assert_eq!(archive.read("a.txt").unwrap().unwrap(), b"stored body");
        assert_eq!(archive.read("b.txt").unwrap().unwrap(), b"deflated body");
        assert_eq!(archive.read("missing").unwrap(), None);
    }

    #[test]
    fn refuses_oversized_declared_entries_before_inflating() {
        let garbage = vec![0xFFu8; 100];
        let huge = TestEntry {
            name: "big".into(),
            payload: garbage.clone(),
            method: 8,
            crc: 0,
            uncompressed: 1_000_000,
            flags: 0,
        };
        assert_eq!(
            ZipArchive::open(&build_zip(&[huge]), LIMITS).err(),
            Some(FormatError::LimitExceeded)
        );
        let ratio = TestEntry {
            name: "ratio".into(),
            payload: garbage,
            method: 8,
            crc: 0,
            uncompressed: 50_000,
            flags: 0,
        };
        assert_eq!(
            ZipArchive::open(&build_zip(&[ratio]), LIMITS).err(),
            Some(FormatError::LimitExceeded)
        );
        let total: Vec<TestEntry> = ["x", "y"]
            .iter()
            .map(|name| {
                let mut e = TestEntry::stored(name, &[0u8; 10]);
                e.uncompressed = 80_000;
                e.payload = vec![0u8; 1_000];
                e
            })
            .collect();
        assert_eq!(
            ZipArchive::open(&build_zip(&total), LIMITS).err(),
            Some(FormatError::LimitExceeded)
        );
    }

    #[test]
    fn lying_declared_size_is_capped_during_inflate() {
        let bomb = TestEntry {
            name: "bomb".into(),
            payload: raw_zero_bomb(),
            method: 8,
            crc: 0,
            uncompressed: 1_000,
            flags: 0,
        };
        let zip = build_zip(&[bomb]);
        let mut archive = ZipArchive::open(&zip, LIMITS).unwrap();
        assert_eq!(archive.read("bomb"), Err(FormatError::LimitExceeded));
        let mut short = TestEntry::stored("short", b"abc");
        short.uncompressed = 4;
        let zip = build_zip(&[short]);
        let mut archive = ZipArchive::open(&zip, LIMITS).unwrap();
        assert_eq!(archive.read("short"), Err(FormatError::Malformed));
    }

    #[test]
    fn bad_crc_is_malformed() {
        let mut entry = TestEntry::stored("a", b"data");
        entry.crc ^= 1;
        let zip = build_zip(&[entry]);
        let mut archive = ZipArchive::open(&zip, LIMITS).unwrap();
        assert_eq!(archive.read("a"), Err(FormatError::Malformed));
    }

    #[test]
    fn rejects_unsafe_names_and_encryption() {
        for name in ["../evil.xml", "a/../../b", "/etc/passwd", "a\\b", "C:/x"] {
            let zip = build_zip(&[TestEntry::stored(name, b"x")]);
            assert_eq!(
                ZipArchive::open(&zip, LIMITS).err(),
                Some(FormatError::Forbidden),
                "{name}"
            );
        }
        let mut encrypted = TestEntry::stored("a", b"x");
        encrypted.flags = 1;
        assert_eq!(
            ZipArchive::open(&build_zip(&[encrypted]), LIMITS).err(),
            Some(FormatError::Forbidden)
        );
        let mut lzma = TestEntry::stored("a", b"x");
        lzma.method = 14;
        assert_eq!(
            ZipArchive::open(&build_zip(&[lzma]), LIMITS).err(),
            Some(FormatError::Forbidden)
        );
    }

    #[test]
    fn rejects_truncated_or_overfull_archives() {
        let zip = build_zip(&[TestEntry::stored("a", b"x")]);
        assert_eq!(
            ZipArchive::open(&zip[..zip.len() - 1], LIMITS).err(),
            Some(FormatError::Malformed)
        );
        assert_eq!(
            ZipArchive::open(&zip[..10], LIMITS).err(),
            Some(FormatError::Malformed)
        );
        assert_eq!(
            ZipArchive::open(b"", LIMITS).err(),
            Some(FormatError::Malformed)
        );
        let many: Vec<TestEntry> = (0..11)
            .map(|i| TestEntry::stored(&format!("f{i}"), b"x"))
            .collect();
        assert_eq!(
            ZipArchive::open(&build_zip(&many), LIMITS).err(),
            Some(FormatError::LimitExceeded)
        );
        let dup = build_zip(&[TestEntry::stored("a", b"x"), TestEntry::stored("a", b"y")]);
        assert_eq!(
            ZipArchive::open(&dup, LIMITS).err(),
            Some(FormatError::Malformed)
        );
    }
}
