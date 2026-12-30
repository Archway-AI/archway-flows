use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

use async_trait::async_trait;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{sync::Mutex, task::spawn_blocking};

use crate::{DataError, validate_org_id};

pub const DEFAULT_EXTERNALIZE_THRESHOLD_BYTES: usize = 64 * 1024;

const BLOB_REF_MAX_JSON_BYTES: usize = 255;
const BLOB_REF_JSON_SCAFFOLD_BYTES: usize = 62;
const MAX_U64_DECIMAL_DIGITS: usize = 20;
const HEX_SHA256_LEN: usize = 64;
const HEX_BLOB_KEY_LEN: usize = HEX_SHA256_LEN + ".blob".len();
pub const MAX_ORG_WITH_HEX_FILENAME: usize = BLOB_REF_MAX_JSON_BYTES
    - BLOB_REF_JSON_SCAFFOLD_BYTES
    - MAX_U64_DECIMAL_DIGITS
    - HEX_SHA256_LEN
    - HEX_BLOB_KEY_LEN;
const COMPACT_KEY: &str = "v1";
const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_4BIT_ALIGNED_TAIL: &[u8; 16] = b"AEIMQUYcgkosw048";

fn compact_digest(digest: &[u8; 32]) -> String {
    let mut encoded = String::with_capacity(43);
    let mut bits = 0u16;
    let mut count = 0;
    for byte in digest {
        bits = (bits << 8) | u16::from(*byte);
        count += 8;
        while count >= 6 {
            count -= 6;
            encoded.push(BASE64URL[usize::from((bits >> count) & 63)] as char);
        }
    }
    encoded.push(BASE64URL[usize::from((bits << 2) & 63)] as char);
    encoded
}

fn valid_compact_digest(text: &str) -> bool {
    let Some((last, rest)) = text.as_bytes().split_last() else {
        return false;
    };
    rest.len() == 42
        && rest.iter().all(|b| BASE64URL.contains(b))
        && BASE64URL_4BIT_ALIGNED_TAIL.contains(last)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobRef {
    pub sha256: String,
    pub bytes: usize,
    pub org_id: String,
    pub storage_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlobRefEnvelope {
    #[serde(rename = "$blobRef")]
    pub blob_ref: BlobRef,
}

impl BlobRef {
    fn new(org_id: &str, bytes: &[u8]) -> Self {
        let digest = Sha256::digest(bytes);
        let (sha256, storage_key) = if org_id.len() <= MAX_ORG_WITH_HEX_FILENAME {
            let sha256 = hex::encode(digest);
            let key = format!("{sha256}.blob");
            (sha256, key)
        } else {
            (compact_digest(&digest.into()), COMPACT_KEY.to_owned())
        };
        Self {
            storage_key,
            sha256,
            bytes: bytes.len(),
            org_id: org_id.to_owned(),
        }
    }

    fn validate(&self, org_id: &str) -> Result<(), DataError> {
        validate_org_id(org_id)?;
        if self.org_id != org_id {
            return Err(DataError::CrossOrgAccess);
        }
        if self.storage_key == COMPACT_KEY {
            if !valid_compact_digest(&self.sha256) {
                return Err(DataError::InvalidBlobRef);
            }
        } else if self.sha256.len() != 64
            || !self
                .sha256
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(DataError::InvalidBlobRef);
        }
        Ok(())
    }

    fn validate_storage_key(&self, org_id: &str) -> Result<(), DataError> {
        self.validate(org_id)?;
        if self.storage_key.contains(['\\', ':'])
            || self.storage_key.contains(char::is_control)
            || self
                .storage_key
                .split('/')
                .any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(DataError::InvalidBlobRef);
        }
        Ok(())
    }

    fn validate_file_key(&self, org_id: &str) -> Result<(), DataError> {
        self.validate(org_id)?;
        if self.storage_key != COMPACT_KEY && self.storage_key != self.file_name() {
            return Err(DataError::InvalidBlobRef);
        }
        Ok(())
    }

    fn file_name(&self) -> String {
        format!("{}.blob", self.sha256)
    }

    fn verify(&self, bytes: &[u8]) -> Result<(), DataError> {
        if bytes.len() != self.bytes {
            return Err(DataError::IntegrityMismatch);
        }
        let digest = Sha256::digest(bytes);
        let encoded = if self.storage_key == COMPACT_KEY {
            compact_digest(&digest.into())
        } else {
            hex::encode(digest)
        };
        if encoded != self.sha256 {
            return Err(DataError::IntegrityMismatch);
        }
        Ok(())
    }
}

#[async_trait]
pub trait BlobStore: Send + Sync {
    async fn put(&self, org_id: &str, bytes: Bytes) -> Result<BlobRef, DataError>;
    async fn get(&self, org_id: &str, blob_ref: &BlobRef) -> Result<Bytes, DataError>;
}

#[derive(Default)]
pub struct InMemoryBlobStore {
    blobs: Mutex<BTreeMap<(String, String), Bytes>>,
}

impl InMemoryBlobStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl BlobStore for InMemoryBlobStore {
    async fn put(&self, org_id: &str, bytes: Bytes) -> Result<BlobRef, DataError> {
        validate_org_id(org_id)?;
        let blob_ref = BlobRef::new(org_id, &bytes);
        let key = (org_id.to_owned(), blob_ref.sha256.clone());
        self.blobs.lock().await.insert(key, bytes);
        Ok(blob_ref)
    }

    async fn get(&self, org_id: &str, blob_ref: &BlobRef) -> Result<Bytes, DataError> {
        blob_ref.validate_file_key(org_id)?;
        let key = (org_id.to_owned(), blob_ref.sha256.clone());
        let bytes = self
            .blobs
            .lock()
            .await
            .get(&key)
            .cloned()
            .ok_or(DataError::BlobNotFound)?;
        blob_ref.verify(&bytes)?;
        Ok(bytes)
    }
}

pub struct LocalDiskBlobStore {
    root: PathBuf,
}

impl LocalDiskBlobStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
}

fn checked_directory(root: &Path, org_id: &str, create: bool) -> Result<PathBuf, DataError> {
    let name = hex::encode(Sha256::digest(org_id.as_bytes()));
    if create {
        let dir_path = root.join(&name);
        if fs::symlink_metadata(&dir_path).is_err() {
            #[cfg(unix)]
            {
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true).mode(0o2770);
                builder.create(&dir_path)?;
                let _ = fs::set_permissions(&dir_path, fs::Permissions::from_mode(0o2770));
            }
            #[cfg(not(unix))]
            fs::create_dir_all(&dir_path)?;
        }
    }
    let directory = fs::canonicalize(root)?.join(name);
    let meta = fs::symlink_metadata(&directory)?;
    if !meta.is_dir() || fs::canonicalize(&directory)? != directory {
        return Err(DataError::InvalidBlobRef);
    }
    #[cfg(unix)]
    if create && (meta.permissions().mode() & 0o2770) != 0o2770 {
        let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o2770));
    }
    Ok(directory)
}

fn write_atomic(directory: &Path, storage_key: &str, bytes: &[u8]) -> io::Result<()> {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let temporary = directory.join(format!(".{}-{id}.tmp", std::process::id()));
    #[cfg(unix)]
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    #[cfg(not(unix))]
    let mut file = File::create_new(&temporary)?;
    if let Err(error) = file
        .write_all(bytes)
        .and_then(|()| {
            #[cfg(unix)]
            file.set_permissions(fs::Permissions::from_mode(0o640))?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temporary, directory.join(storage_key)))
    {
        drop(file);
        let _ = fs::remove_file(temporary);
        return Err(error);
    }
    #[cfg(unix)]
    File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(directory)?
        .sync_all()?;
    Ok(())
}

fn read_blob(path: &Path, blob_ref: &BlobRef) -> Result<Bytes, DataError> {
    #[cfg(unix)]
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| match error.raw_os_error() {
            Some(libc::ELOOP) => DataError::InvalidBlobRef,
            _ => DataError::Io(error),
        })?;
    #[cfg(not(unix))]
    let file = {
        if !fs::symlink_metadata(path)?.is_file() {
            return Err(DataError::InvalidBlobRef);
        }
        File::open(path)?
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(DataError::InvalidBlobRef);
    }
    if metadata.len() != blob_ref.bytes as u64 {
        return Err(DataError::IntegrityMismatch);
    }
    let mut bytes = Vec::new();
    file.take(metadata.len().saturating_add(1))
        .read_to_end(&mut bytes)?;
    blob_ref.verify(&bytes)?;
    Ok(Bytes::from(bytes))
}

#[async_trait]
impl BlobStore for LocalDiskBlobStore {
    async fn put(&self, org_id: &str, bytes: Bytes) -> Result<BlobRef, DataError> {
        validate_org_id(org_id)?;
        let root = self.root.clone();
        let blob_ref = BlobRef::new(org_id, &bytes);
        spawn_blocking(move || {
            let directory = checked_directory(&root, &blob_ref.org_id, true)?;
            write_atomic(&directory, &blob_ref.file_name(), &bytes)?;
            Ok(blob_ref)
        })
        .await
        .map_err(io::Error::other)?
    }

    async fn get(&self, org_id: &str, blob_ref: &BlobRef) -> Result<Bytes, DataError> {
        blob_ref.validate_file_key(org_id)?;
        let root = self.root.clone();
        let blob_ref = blob_ref.clone();
        spawn_blocking(move || {
            let path =
                checked_directory(&root, &blob_ref.org_id, false)?.join(blob_ref.file_name());
            read_blob(&path, &blob_ref)
        })
        .await
        .map_err(io::Error::other)?
        .map_err(|error| match error {
            DataError::Io(e) if e.kind() == io::ErrorKind::NotFound => DataError::BlobNotFound,
            other => other,
        })
    }
}

pub async fn externalize_if_large(
    store: &dyn BlobStore,
    org_id: &str,
    value: Value,
    threshold_bytes: usize,
) -> Result<Value, DataError> {
    validate_org_id(org_id)?;
    let bytes = Bytes::from(serde_json::to_vec(&value)?);
    if bytes.len() <= threshold_bytes {
        return Ok(value);
    }
    let blob_ref = store.put(org_id, bytes.clone()).await?;
    blob_ref.validate_storage_key(org_id)?;
    blob_ref.verify(&bytes)?;
    Ok(serde_json::to_value(BlobRefEnvelope { blob_ref })?)
}

pub async fn hydrate_if_ref(
    store: &dyn BlobStore,
    org_id: &str,
    value: Value,
) -> Result<Value, DataError> {
    validate_org_id(org_id)?;
    let Some(reference) = value.get("$blobRef") else {
        return Ok(value);
    };
    if !reference.is_object() {
        return Err(DataError::InvalidBlobRef);
    }
    let envelope: BlobRefEnvelope =
        serde_json::from_value(value).map_err(|_| DataError::InvalidBlobRef)?;
    let blob_ref = envelope.blob_ref;
    blob_ref.validate_storage_key(org_id)?;
    let bytes = store.get(org_id, &blob_ref).await?;
    blob_ref.verify(&bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn failed_rename_leaves_no_temporary_file() -> io::Result<()> {
        let dir = tempdir()?;
        fs::create_dir(dir.path().join("occupied"))?;
        assert!(write_atomic(dir.path(), "occupied", b"data").is_err());
        assert!(dir.path().join("occupied").is_dir());
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn directory_sync_error_is_reported_after_rename() -> io::Result<()> {
        use std::os::unix::fs::PermissionsExt;

        const WRITE_EXEC_NO_READ: u32 = 0o300;
        let dir = tempdir()?;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(WRITE_EXEC_NO_READ))?;
        let can_open = File::open(dir.path()).is_ok();
        let result = write_atomic(dir.path(), "blob", b"data");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700))?;
        assert_eq!(fs::read(dir.path().join("blob"))?, b"data");
        if can_open {
            result?;
        } else {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn read_rejects_symlink_swapped_in_after_path_check() -> io::Result<()> {
        use std::os::unix::fs::symlink;

        let dir = tempdir()?;
        let reference = BlobRef::new("A", b"data");
        let path = dir.path().join(reference.file_name());
        fs::write(&path, b"data")?;
        assert!(fs::symlink_metadata(&path)?.is_file());
        let target = dir.path().join("target");
        fs::rename(&path, &target)?;
        symlink(target, &path)?;
        assert!(matches!(
            read_blob(&path, &reference),
            Err(DataError::InvalidBlobRef)
        ));
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn tenant_directory_and_blob_modes_support_shared_group_writers()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempdir()?;
        let store = LocalDiskBlobStore::new(dir.path());
        let blob_ref = store
            .put("org_shared", Bytes::from_static(b"shared-payload"))
            .await?;
        let org_dir = checked_directory(dir.path(), "org_shared", false)?;
        let dir_mode = fs::metadata(&org_dir)?.permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o770);
        let file_mode = fs::metadata(org_dir.join(blob_ref.file_name()))?
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o640);
        fs::set_permissions(&org_dir, fs::Permissions::from_mode(0o750))?;
        store
            .put("org_shared", Bytes::from_static(b"second-payload"))
            .await?;
        assert_eq!(fs::metadata(&org_dir)?.permissions().mode() & 0o777, 0o770);
        Ok(())
    }
}
