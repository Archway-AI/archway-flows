use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use async_trait::async_trait;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{sync::Mutex, task::spawn_blocking};

use crate::{DataError, validate_org_id};

pub const DEFAULT_EXTERNALIZE_THRESHOLD_BYTES: usize = 64 * 1024;

// With 62 bytes of JSON framing and up to 20 for the length, a 128-byte
// tenant ID leaves 45 bytes for the digest and storage key combined.
const MAX_ORG_WITH_HEX_FILENAME: usize = 255 - 62 - 20 - 64 - 69;
const COMPACT_KEY: &str = "v1";
const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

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
    // The final base64url digit has four data bits followed by two zero bits.
    rest.len() == 42
        && rest.iter().all(|b| BASE64URL.contains(b))
        && BASE64URL.iter().step_by(4).any(|digit| digit == last)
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
            || self.storage_key.contains(['\\', ':'])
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

fn checked_directory(root: &Path, org_id: &str) -> Result<PathBuf, DataError> {
    let directory = fs::canonicalize(root)?.join(org_id);
    if !fs::symlink_metadata(&directory)?.is_dir() || fs::canonicalize(&directory)? != directory {
        return Err(DataError::InvalidBlobRef);
    }
    Ok(directory)
}

fn write_atomic(directory: &Path, storage_key: &str, bytes: &[u8]) -> io::Result<()> {
    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let temporary = directory.join(format!(".{}-{id}.tmp", std::process::id()));
    let mut file = File::create_new(&temporary)?;
    let result = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .and_then(|()| fs::rename(&temporary, directory.join(storage_key)));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[async_trait]
impl BlobStore for LocalDiskBlobStore {
    async fn put(&self, org_id: &str, bytes: Bytes) -> Result<BlobRef, DataError> {
        validate_org_id(org_id)?;
        let root = self.root.clone();
        let blob_ref = BlobRef::new(org_id, &bytes);
        spawn_blocking(move || {
            fs::create_dir_all(root.join(&blob_ref.org_id))?;
            let directory = checked_directory(&root, &blob_ref.org_id)?;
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
            let path = checked_directory(&root, &blob_ref.org_id)?.join(blob_ref.file_name());
            let metadata = fs::symlink_metadata(&path)?;
            if !metadata.is_file() {
                return Err(DataError::InvalidBlobRef);
            }
            if metadata.len() != blob_ref.bytes as u64 {
                return Err(DataError::IntegrityMismatch);
            }
            let bytes = Bytes::from(fs::read(path)?);
            blob_ref.verify(&bytes)?;
            Ok(bytes)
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
    blob_ref.validate(org_id)?;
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
    blob_ref.validate(org_id)?;
    let bytes = store.get(org_id, &blob_ref).await?;
    blob_ref.verify(&bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}
