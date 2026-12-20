use std::{collections::BTreeSet, fs, sync::Arc};

use async_trait::async_trait;
use bytes::Bytes;
use flows_data::{
    BlobRef, BlobRefEnvelope, BlobStore, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, DataError,
    DedupeDecision::{Duplicate, Unique},
    DedupeStore, FlowStateKv, InMemoryBlobStore, InMemoryDedupeStore, InMemoryFlowStateKv,
    LocalDiskBlobStore, dedupe_items, externalize_if_large, hash_dedupe_key, hydrate_if_ref,
};
use flows_kernel::canonical::canonical_digest;
use proptest::prelude::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

#[test]
fn dedupe_evaluates_each_loop_with_base_context_and_canonical_keys() -> Result<(), DataError> {
    let items = [
        json!({"key": {"id": 1}, "first": true}),
        json!({"key": {"id": 1.0}, "first": false}),
        json!({"key": {"id": 2}}),
        json!({}),
    ];
    let base = json!({"vars": {"fallback": {"id": 2}}, "loop": {"item": null}});
    let kept = dedupe_items(
        &items,
        "coalesce(loop.item.key, vars.fallback)",
        Some(&base),
    )?;
    assert_eq!(kept, [items[0].clone(), items[2].clone()]);
    assert_eq!(dedupe_items(&items, "loop.index", None)?, items);
    assert_eq!(base["loop"]["item"], Value::Null);
    assert_eq!(
        hash_dedupe_key(&json!(1.0))?,
        canonical_digest("flows-dedupe/v1", &json!(1))?
    );
    assert!(matches!(
        dedupe_items(&[], "bad(", None),
        Err(DataError::Expr(_))
    ));
    assert!(matches!(
        dedupe_items(&[json!(u64::MAX)], "loop.item", None),
        Err(DataError::Canonical(_))
    ));
    assert!(matches!(
        dedupe_items(&items, "loop.item", Some(&Value::Null)),
        Err(DataError::NotAnObject)
    ));
    Ok(())
}

proptest! {
    #[test]
    fn dedupe_keeps_the_first_occurrence_in_each_permutation(
        pairs in prop::collection::vec((0u8..16, any::<u32>()), 0..100)
    ) {
        let mut items = pairs.iter().map(|(id, order)| json!({"id": id, "order": order})).collect::<Vec<_>>();
        let ids = pairs.iter().map(|(id, _)| u64::from(*id)).collect::<BTreeSet<_>>();
        for _ in 0..2 {
            let kept = dedupe_items(&items, "loop.item.id", None)?;
            let mut seen = BTreeSet::new();
            let expected = items.iter()
                .filter(|item| seen.insert(item["id"].as_u64().unwrap()))
                .cloned().collect::<Vec<_>>();
            prop_assert_eq!(&seen, &ids);
            prop_assert_eq!(kept, expected);
            items.sort_by_key(|item| item["order"].as_u64());
        }
    }
}

#[tokio::test]
async fn dedupe_windows_are_atomic_scoped_and_non_sliding() -> Result<(), DataError> {
    let store = Arc::new(InMemoryDedupeStore::new());
    let key = hash_dedupe_key(&json!("event"))?;
    let mut attempts = tokio::task::JoinSet::new();
    for _ in 0..16 {
        let store = store.clone();
        let key = key.clone();
        attempts.spawn(async move { store.check_and_mark_at("A", "flow", &key, 5, 100).await });
    }
    let mut unique = 0;
    while let Some(result) = attempts.join_next().await {
        if result.unwrap()? == Unique {
            unique += 1;
        }
    }
    assert_eq!(unique, 1);
    assert_eq!(
        store.check_and_mark_at("B", "flow", &key, 5, 100).await?,
        Unique
    );
    assert_eq!(
        store.check_and_mark_at("A", "other", &key, 5, 100).await?,
        Unique
    );
    assert_eq!(
        store.check_and_mark_at("A", "flow", &key, 30, 104).await?,
        Duplicate
    );
    assert_eq!(
        store.check_and_mark_at("A", "flow", &key, 5, 105).await?,
        Unique
    );
    assert!(matches!(
        store.check_and_mark("bad/org", "flow", &key, 5).await,
        Err(DataError::InvalidOrgId)
    ));
    assert!(matches!(
        store.check_and_mark("A", "", &key, 5).await,
        Err(DataError::InvalidKey)
    ));
    assert!(matches!(
        store.check_and_mark("A", "flow", &key, 0).await,
        Err(DataError::InvalidTtl)
    ));
    assert!(matches!(
        store
            .check_and_mark_at("A", "flow", &key, 1, u64::MAX)
            .await,
        Err(DataError::InvalidTtl)
    ));
    Ok(())
}

#[tokio::test]
async fn kv_expiry_replacement_and_delete_respect_tenant_and_namespace() -> Result<(), DataError> {
    let kv = InMemoryFlowStateKv::new();
    kv.set_at("A", "flow", "k", json!(1), Some(5), 100).await?;
    kv.set_at("B", "flow", "k", json!(2), Some(5), 100).await?;
    kv.set_at("A", "other", "k", json!(3), None, 100).await?;
    assert_eq!(kv.get_at("A", "flow", "k", 104).await?, Some(json!(1)));
    kv.set_at("A", "flow", "k", json!(4), Some(6), 104).await?;
    assert_eq!(kv.get_at("B", "flow", "k", 105).await?, None);
    assert_eq!(kv.get_at("A", "flow", "k", 105).await?, Some(json!(4)));
    assert!(!kv.delete_at("A", "flow", "k", 110).await?);
    assert_eq!(kv.get_at("A", "other", "k", 110).await?, Some(json!(3)));
    assert!(kv.delete("A", "other", "k").await?);
    assert!(!kv.delete("A", "other", "k").await?);
    kv.set("A", "flow", "k", Value::Null, None).await?;
    assert_eq!(kv.get("A", "flow", "k").await?, Some(Value::Null));
    assert!(matches!(
        kv.get("A", "  ", "key").await,
        Err(DataError::InvalidKey)
    ));
    assert!(matches!(
        kv.get("A", "flow", "bad\0key").await,
        Err(DataError::InvalidKey)
    ));
    assert!(matches!(
        kv.delete("bad.org", "flow", "k").await,
        Err(DataError::InvalidOrgId)
    ));
    assert!(matches!(
        kv.set("A", "flow", "k", json!(5), Some(0)).await,
        Err(DataError::InvalidTtl)
    ));
    assert!(matches!(
        kv.set_at("A", "flow", "k", json!(5), Some(1), u64::MAX)
            .await,
        Err(DataError::InvalidTtl)
    ));
    assert_eq!(kv.get("A", "flow", "k").await?, Some(Value::Null));
    Ok(())
}

async fn check_large_blob(store: &dyn BlobStore, org: &str) -> Result<(), DataError> {
    let value = json!({"body": "λ".repeat(524_289), "id": u64::MAX});
    let envelope = externalize_if_large(
        store,
        org,
        value.clone(),
        DEFAULT_EXTERNALIZE_THRESHOLD_BYTES,
    )
    .await?;
    assert!(serde_json::to_vec(&envelope)?.len() < 256);
    assert_eq!(envelope["$blobRef"]["orgId"], org);
    let BlobRefEnvelope { mut blob_ref } = serde_json::from_value(envelope.clone())?;
    assert!(blob_ref.bytes > 1024 * 1024);
    assert_eq!(hydrate_if_ref(store, org, envelope.clone()).await?, value);
    assert!(matches!(
        hydrate_if_ref(store, "other", envelope).await,
        Err(DataError::CrossOrgAccess)
    ));
    assert!(matches!(
        store.get("other", &blob_ref).await,
        Err(DataError::CrossOrgAccess)
    ));
    blob_ref.bytes += 1;
    assert!(matches!(
        store.get(org, &blob_ref).await,
        Err(DataError::IntegrityMismatch)
    ));
    blob_ref.org_id = "other".into();
    assert!(matches!(
        store.get("other", &blob_ref).await,
        Err(DataError::BlobNotFound)
    ));
    Ok(())
}

#[tokio::test]
async fn large_blobs_round_trip_with_small_tenant_scoped_envelopes() -> Result<(), DataError> {
    let dir = tempdir()?;
    let memory = InMemoryBlobStore::new();
    let disk = LocalDiskBlobStore::new(dir.path());
    for org in ["a1e92a24-cd77-468f-927c-043d87a7b004", &"x".repeat(128)] {
        check_large_blob(&memory, org).await?;
        check_large_blob(&disk, org).await?;
    }
    Ok(())
}

#[tokio::test]
async fn compact_addresses_keep_all_sha256_bits_and_distinguish_blobs() -> Result<(), DataError> {
    let store = InMemoryBlobStore::new();
    let org = "x".repeat(128);
    let first = store.put(&org, Bytes::from_static(b"abc")).await?;
    assert_eq!(first.sha256, "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    let second = store.put(&org, Bytes::from_static(b"def")).await?;
    assert_eq!(store.get(&org, &first).await?, "abc");
    assert_eq!(store.get(&org, &second).await?, "def");
    let mut malformed = first;
    malformed.sha256.replace_range(42.., "B");
    assert!(matches!(
        store.get(&org, &malformed).await,
        Err(DataError::InvalidBlobRef)
    ));
    malformed.sha256 = format!("../{}", "A".repeat(40));
    assert!(matches!(
        store.get(&org, &malformed).await,
        Err(DataError::InvalidBlobRef)
    ));
    Ok(())
}

#[tokio::test]
async fn compact_json_threshold_is_exclusive_and_envelope_is_strict() -> Result<(), DataError> {
    let store = InMemoryBlobStore::new();
    let value = json!({"name":"λ"});
    let len = serde_json::to_vec(&value)?.len();
    assert_eq!(
        externalize_if_large(&store, "A", value.clone(), len).await?,
        value
    );
    assert_eq!(hydrate_if_ref(&store, "A", value.clone()).await?, value);
    let envelope = externalize_if_large(&store, "A", value, len - 1).await?;
    let mut extra = envelope.clone();
    extra["extra"] = json!(1);
    let mut inner_extra = envelope.clone();
    inner_extra["$blobRef"]["extra"] = json!(1);
    let reference = &envelope["$blobRef"];
    let tuple = json!({"$blobRef": [
        reference["sha256"], reference["bytes"], reference["orgId"], reference["storageKey"]
    ]});
    let mut invalid_digest = envelope;
    invalid_digest["$blobRef"]["sha256"] = json!("ab");
    for malformed in [
        extra,
        inner_extra,
        tuple,
        invalid_digest,
        json!({"$blobRef":false}),
        json!({"$blobRef":{}}),
    ] {
        assert!(matches!(
            hydrate_if_ref(&store, "A", malformed).await,
            Err(DataError::InvalidBlobRef)
        ));
    }
    assert!(matches!(
        externalize_if_large(&store, "../", Value::Null, 1024).await,
        Err(DataError::InvalidOrgId)
    ));
    Ok(())
}

struct CorruptStore;

#[async_trait]
impl BlobStore for CorruptStore {
    async fn put(&self, _: &str, _: Bytes) -> Result<BlobRef, DataError> {
        unreachable!()
    }

    async fn get(&self, _: &str, _: &BlobRef) -> Result<Bytes, DataError> {
        Ok(Bytes::from_static(b"2"))
    }
}

#[tokio::test]
async fn hydration_checks_custom_store_keys_and_content() -> Result<(), DataError> {
    let mut envelope = externalize_if_large(&InMemoryBlobStore::new(), "A", json!(1), 0).await?;
    for invalid in [
        "../file",
        "/etc/file",
        "path\\file",
        "bad:part",
        "bad\npart",
    ] {
        envelope["$blobRef"]["storageKey"] = json!(invalid);
        assert!(matches!(
            hydrate_if_ref(&CorruptStore, "A", envelope.clone()).await,
            Err(DataError::InvalidBlobRef)
        ));
    }
    envelope["$blobRef"]["storageKey"] = json!("objects/valid");
    assert!(matches!(
        hydrate_if_ref(&CorruptStore, "A", envelope).await,
        Err(DataError::IntegrityMismatch)
    ));
    Ok(())
}

fn org_directory_name(org_id: &str) -> String {
    hex::encode(Sha256::digest(org_id.as_bytes()))
}

#[tokio::test]
async fn disk_isolates_case_distinct_orgs_on_case_insensitive_filesystems() -> Result<(), DataError>
{
    let dir = tempdir()?;
    let store = LocalDiskBlobStore::new(dir.path());
    let bytes = Bytes::from_static(b"data");
    let mut reference = store.put("Acme", bytes.clone()).await?;
    reference.org_id = "acme".into();
    assert!(matches!(
        store.get("acme", &reference).await,
        Err(DataError::BlobNotFound)
    ));
    store.put("acme", bytes.clone()).await?;
    assert_eq!(fs::read_dir(dir.path())?.count(), 2);
    for org in ["Acme", "acme"] {
        let path = dir
            .path()
            .join(org_directory_name(org))
            .join(&reference.storage_key);
        assert_eq!(fs::read(path)?, bytes);
    }
    Ok(())
}

#[tokio::test]
async fn disk_rejects_corruption_and_path_traversal_after_concurrent_writes()
-> Result<(), DataError> {
    let dir = tempdir()?;
    let store = LocalDiskBlobStore::new(dir.path());
    let bytes = Bytes::from_static(b"true");
    let (left, right) = tokio::join!(store.put("A", bytes.clone()), store.put("A", bytes.clone()));
    let mut blob_ref = left?;
    assert_eq!(blob_ref, right?);
    let org_dir = dir.path().join(org_directory_name("A"));
    assert_eq!(fs::read_dir(&org_dir)?.count(), 1);
    let path = org_dir.join(format!("{}.blob", blob_ref.sha256));
    assert_eq!(fs::read(&path)?.as_slice(), bytes.as_ref());
    for corrupt in ["null", "0"] {
        fs::write(&path, corrupt)?;
        assert!(matches!(
            store.get("A", &blob_ref).await,
            Err(DataError::IntegrityMismatch)
        ));
    }
    for invalid in ["../file", "/etc/file", "path\\file", "other.blob"] {
        blob_ref.storage_key = invalid.into();
        assert!(matches!(
            store.get("A", &blob_ref).await,
            Err(DataError::InvalidBlobRef)
        ));
    }
    assert!(matches!(
        store.put("../escape", bytes).await,
        Err(DataError::InvalidOrgId)
    ));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn disk_rejects_symlinked_tenant_directories_and_files() -> Result<(), DataError> {
    use std::os::unix::fs::symlink;

    let dir = tempdir()?;
    let store = LocalDiskBlobStore::new(dir.path());
    let bytes = Bytes::from_static(b"true");
    let mut blob_ref = store.put("A", bytes.clone()).await?;
    let tenant = dir.path().join(org_directory_name("A"));
    symlink(&tenant, dir.path().join(org_directory_name("B")))?;
    assert!(matches!(
        store.put("B", bytes).await,
        Err(DataError::InvalidBlobRef)
    ));
    blob_ref.org_id = "B".into();
    assert!(matches!(
        store.get("B", &blob_ref).await,
        Err(DataError::InvalidBlobRef)
    ));
    let other = dir.path().join(org_directory_name("C"));
    fs::create_dir(&other)?;
    symlink(
        tenant.join(&blob_ref.storage_key),
        other.join(&blob_ref.storage_key),
    )?;
    blob_ref.org_id = "C".into();
    assert!(matches!(
        store.get("C", &blob_ref).await,
        Err(DataError::InvalidBlobRef)
    ));
    Ok(())
}
