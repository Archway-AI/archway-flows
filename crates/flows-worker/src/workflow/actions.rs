use flows_kernel::canonical::canonicalize_json;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, hash::Hash, ops::Deref};

pub(crate) const MAX_INLINE_ACTION_ID_BYTES: usize = 32 * 1024;
pub(crate) const COMPLETED_ACTIONS_DOMAIN: &str = "archway.flows.completed-actions.v1";
const IDS: &str = "completedActionIds";
const COUNT: &str = "completedActionCount";
const SHA256: &str = "completedActionIdsSha256";
pub(crate) const MAX_INLINE_COMPENSATION_BYTES: usize = 32 * 1024;
pub(crate) const COMPENSATIONS_DOMAIN: &str = "archway.flows.compensations.v1";
const COMPENSATIONS: &str = "compensations";
const COMPENSATION_COUNT: &str = "compensationCount";
const COMPENSATIONS_SHA256: &str = "compensationRecordsSha256";
const INVALID_EVIDENCE: &str = "INVALID_COMPLETED_ACTIONS";

#[derive(Clone, Debug, PartialEq, Eq)]
struct Distinct<T: Eq + Hash> {
    items: Vec<T>,
    seen: HashSet<T>,
}

impl<T: Eq + Hash> Default for Distinct<T> {
    fn default() -> Self {
        Self {
            items: Vec::new(),
            seen: HashSet::new(),
        }
    }
}

impl<T: Clone + Eq + Hash> Distinct<T> {
    fn insert(&mut self, item: T) {
        if self.seen.insert(item.clone()) {
            self.items.push(item);
        }
    }

    fn insert_ref(&mut self, item: &T) {
        if !self.seen.contains(item) {
            self.insert(item.clone());
        }
    }

    fn merge(&mut self, other: &Self) {
        for item in &other.items {
            self.insert_ref(item);
        }
    }

    fn into_vec(self) -> Vec<T> {
        self.items
    }
}

impl<T: Eq + Hash> Deref for Distinct<T> {
    type Target = [T];

    fn deref(&self) -> &[T] {
        &self.items
    }
}

fn canonical(value: &Value) -> String {
    canonicalize_json(value).unwrap_or_else(|_| value.to_string())
}

fn canonical_array<T>(hasher: &mut Sha256, entries: &[T], encode: impl Fn(&T) -> Value) {
    hasher.update(b"[");
    for (index, entry) in entries.iter().enumerate() {
        if index != 0 {
            hasher.update(b",");
        }
        hasher.update(canonical(&encode(entry)).as_bytes());
    }
    hasher.update(b"]");
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Omitted {
    count: u64,
    sha256: String,
}

impl Omitted {
    fn open(listed: usize, count: Option<u64>, sha256: Option<String>) -> Result<Option<Self>, ()> {
        match (count, sha256) {
            (None, None) => Ok(None),
            (Some(count), Some(sha256)) => {
                let listed = listed as u64;
                let well_formed = sha256.len() == 64
                    && sha256
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
                if count <= listed || !well_formed {
                    return Err(());
                }
                Ok(Some(Self {
                    count: count - listed,
                    sha256,
                }))
            }
            _ => Err(()),
        }
    }

    fn total(listed: usize, omitted: &[Self]) -> u64 {
        omitted.iter().fold(listed as u64, |total, omitted| {
            total.saturating_add(omitted.count)
        })
    }

    fn digest<T: Serialize>(domain: &str, field: &str, listed: &[T], omitted: &[Self]) -> String {
        let mut hasher = Sha256::new()
            .chain_update(domain.as_bytes())
            .chain_update([0]);
        let key = |hasher: &mut Sha256, name: &str| {
            hasher.update(canonical(&json!(name)).as_bytes());
            hasher.update(b":");
        };
        let entries = |hasher: &mut Sha256| {
            key(hasher, field);
            canonical_array(hasher, listed, |entry| json!(entry));
        };
        let remainder = |hasher: &mut Sha256| {
            key(hasher, "omitted");
            canonical_array(
                hasher,
                omitted,
                |omitted| json!({"count": omitted.count, "sha256": omitted.sha256}),
            );
        };
        hasher.update(b"{");
        if field.encode_utf16().lt("omitted".encode_utf16()) {
            entries(&mut hasher);
            hasher.update(b",");
            remainder(&mut hasher);
        } else {
            remainder(&mut hasher);
            hasher.update(b",");
            entries(&mut hasher);
        }
        hasher.update(b"}");
        hex::encode(hasher.finalize())
    }
}

fn inline_len<T: Serialize>(listed: &[T], limit: usize) -> usize {
    let mut bytes = 2usize;
    listed
        .iter()
        .take_while(|entry| {
            let encoded = serde_json::to_vec(entry).map_or(limit, |encoded| encoded.len());
            bytes = bytes.saturating_add(encoded + 1);
            bytes <= limit
        })
        .count()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(into = "Sealed", try_from = "Sealed")]
pub(crate) struct ActionIds {
    ids: Distinct<String>,
    omitted: Distinct<Omitted>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sealed {
    #[serde(default)]
    completed_action_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completed_action_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completed_action_ids_sha256: Option<String>,
}

impl ActionIds {
    pub(crate) fn is_empty(&self) -> bool {
        self.ids.is_empty() && self.omitted.is_empty()
    }

    pub(crate) fn count(&self) -> u64 {
        Omitted::total(self.ids.len(), &self.omitted)
    }

    pub(crate) fn first(&self) -> Option<&String> {
        self.ids.first()
    }

    pub(crate) fn insert(&mut self, action_id: &str) {
        if !self.ids.seen.contains(action_id) {
            self.ids.insert(action_id.to_owned());
        }
    }

    pub(crate) fn extend(&mut self, other: &Self) {
        self.ids.merge(&other.ids);
        self.omitted.merge(&other.omitted);
    }

    pub(crate) fn digest(&self) -> String {
        Omitted::digest(COMPLETED_ACTIONS_DOMAIN, "ids", &self.ids, &self.omitted)
    }

    fn inline_len(&self) -> usize {
        inline_len(&self.ids, MAX_INLINE_ACTION_ID_BYTES)
    }

    pub(crate) fn seal_into(&self, envelope: &mut Value) {
        let Some(fields) = envelope.as_object_mut() else {
            return;
        };
        let sealed = Sealed::from(self.clone());
        fields.insert(IDS.into(), json!(sealed.completed_action_ids));
        if let Some(count) = sealed.completed_action_count {
            fields.insert(COUNT.into(), json!(count));
        }
        if let Some(sha256) = sealed.completed_action_ids_sha256 {
            fields.insert(SHA256.into(), json!(sha256));
        }
    }

    pub(crate) fn open(envelope: &Value) -> Option<Self> {
        if !envelope.is_object() {
            return Some(Self::default());
        }
        Sealed::deserialize(envelope).ok()?.try_into().ok()
    }
}

impl From<Vec<String>> for ActionIds {
    fn from(action_ids: Vec<String>) -> Self {
        action_ids.into_iter().collect()
    }
}

impl FromIterator<String> for ActionIds {
    fn from_iter<I: IntoIterator<Item = String>>(action_ids: I) -> Self {
        let mut actions = Self::default();
        for action_id in action_ids {
            actions.ids.insert(action_id);
        }
        actions
    }
}

impl From<ActionIds> for Sealed {
    fn from(actions: ActionIds) -> Self {
        let inline = actions.inline_len();
        if inline == actions.ids.len() && actions.omitted.is_empty() {
            return Self {
                completed_action_ids: actions.ids.into_vec(),
                completed_action_count: None,
                completed_action_ids_sha256: None,
            };
        }
        let count = actions.count();
        let sha256 = actions.digest();
        let mut completed_action_ids = actions.ids.into_vec();
        completed_action_ids.truncate(inline);
        Self {
            completed_action_ids,
            completed_action_count: Some(count),
            completed_action_ids_sha256: Some(sha256),
        }
    }
}

impl TryFrom<Sealed> for ActionIds {
    type Error = &'static str;

    fn try_from(sealed: Sealed) -> Result<Self, Self::Error> {
        let mut actions = Self::from(sealed.completed_action_ids);
        let omitted = Omitted::open(
            actions.ids.len(),
            sealed.completed_action_count,
            sealed.completed_action_ids_sha256,
        )
        .map_err(|()| INVALID_EVIDENCE)?;
        if let Some(omitted) = omitted {
            actions.omitted.insert(omitted);
        }
        Ok(actions)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Compensation {
    pub(crate) action_id: String,
    pub(crate) receipt_id: Option<String>,
    pub(crate) status: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(into = "SealedCompensations", try_from = "SealedCompensations")]
pub(crate) struct Compensations {
    records: Distinct<Compensation>,
    omitted: Distinct<Omitted>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedCompensations {
    #[serde(default)]
    compensations: Vec<Compensation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compensation_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compensation_records_sha256: Option<String>,
}

impl Compensations {
    pub(crate) fn is_empty(&self) -> bool {
        self.records.is_empty() && self.omitted.is_empty()
    }

    pub(crate) fn count(&self) -> u64 {
        Omitted::total(self.records.len(), &self.omitted)
    }

    #[cfg(test)]
    pub(crate) fn records(&self) -> &[Compensation] {
        &self.records
    }

    pub(crate) fn push(&mut self, compensation: Compensation) {
        self.records.insert(compensation);
    }

    pub(crate) fn extend(&mut self, other: Self) {
        self.records.merge(&other.records);
        self.omitted.merge(&other.omitted);
    }

    pub(crate) fn digest(&self) -> String {
        Omitted::digest(
            COMPENSATIONS_DOMAIN,
            "records",
            &self.records,
            &self.omitted,
        )
    }

    pub(crate) fn seal_into(&self, envelope: &mut Value) {
        let Some(fields) = envelope.as_object_mut() else {
            return;
        };
        let sealed = SealedCompensations::from(self.clone());
        fields.insert(COMPENSATIONS.into(), json!(sealed.compensations));
        if let Some(count) = sealed.compensation_count {
            fields.insert(COMPENSATION_COUNT.into(), json!(count));
        }
        if let Some(sha256) = sealed.compensation_records_sha256 {
            fields.insert(COMPENSATIONS_SHA256.into(), json!(sha256));
        }
    }
}

impl From<Vec<Compensation>> for Compensations {
    fn from(records: Vec<Compensation>) -> Self {
        let mut compensations = Self::default();
        for compensation in records {
            compensations.push(compensation);
        }
        compensations
    }
}

impl From<Compensations> for SealedCompensations {
    fn from(compensations: Compensations) -> Self {
        let inline = inline_len(&compensations.records, MAX_INLINE_COMPENSATION_BYTES);
        if inline == compensations.records.len() && compensations.omitted.is_empty() {
            return Self {
                compensations: compensations.records.into_vec(),
                compensation_count: None,
                compensation_records_sha256: None,
            };
        }
        let count = compensations.count();
        let sha256 = compensations.digest();
        let mut records = compensations.records.into_vec();
        records.truncate(inline);
        Self {
            compensations: records,
            compensation_count: Some(count),
            compensation_records_sha256: Some(sha256),
        }
    }
}

impl TryFrom<SealedCompensations> for Compensations {
    type Error = &'static str;

    fn try_from(sealed: SealedCompensations) -> Result<Self, Self::Error> {
        let mut compensations = Self::from(sealed.compensations);
        let omitted = Omitted::open(
            compensations.records.len(),
            sealed.compensation_count,
            sealed.compensation_records_sha256,
        )
        .map_err(|()| INVALID_EVIDENCE)?;
        if let Some(omitted) = omitted {
            compensations.omitted.insert(omitted);
        }
        Ok(compensations)
    }
}

#[cfg(test)]
impl<const N: usize> PartialEq<[&str; N]> for ActionIds {
    fn eq(&self, other: &[&str; N]) -> bool {
        self.omitted.is_empty() && self.ids.iter().eq(other.iter())
    }
}

#[cfg(test)]
pub(crate) fn action_ids<const N: usize>(action_ids: [&str; N]) -> ActionIds {
    ActionIds::from(action_ids.map(str::to_owned).to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flows_kernel::canonical::canonical_digest;

    const TEMPORAL_PAYLOAD_LIMIT_BYTES: usize = 2 * 1024 * 1024;

    fn many(prefix: &str, count: usize) -> ActionIds {
        ActionIds::from(
            (0..count)
                .map(|index| format!("{prefix}{index:0>250}"))
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn a_small_set_keeps_its_exact_wire_shape() {
        let actions = action_ids(["act_1", "act_2", "act_1"]);
        assert_eq!(actions, ["act_1", "act_2"]);
        let mut envelope = json!({"status":"succeeded"});
        actions.seal_into(&mut envelope);
        assert_eq!(
            envelope,
            json!({"status":"succeeded","completedActionIds":["act_1","act_2"]})
        );
        assert_eq!(ActionIds::open(&envelope), Some(actions.clone()));
        assert_eq!(
            serde_json::to_value(&actions).unwrap(),
            json!({"completedActionIds":["act_1","act_2"]})
        );
        assert_eq!(ActionIds::open(&json!({})), Some(ActionIds::default()));
        assert_eq!(ActionIds::open(&Value::Null), Some(ActionIds::default()));
        assert_eq!(
            ActionIds::open(&json!({"completedActionIds":"act_1"})),
            None
        );
    }

    #[test]
    fn thousands_of_completed_actions_seal_into_a_bounded_verifiable_envelope() {
        let actions = many("act_", 9_000);
        let raw = serde_json::to_vec(&*actions.ids).unwrap();
        assert!(raw.len() > TEMPORAL_PAYLOAD_LIMIT_BYTES);

        let mut envelope = json!({"status":"succeeded","output":null});
        actions.seal_into(&mut envelope);
        let encoded = serde_json::to_vec(&envelope).unwrap();
        assert!(encoded.len() < MAX_INLINE_ACTION_ID_BYTES + 512);
        assert!(encoded.len() < TEMPORAL_PAYLOAD_LIMIT_BYTES);

        let listed = envelope["completedActionIds"].as_array().unwrap();
        assert!(!listed.is_empty() && listed.len() < 9_000);
        assert!(serde_json::to_vec(listed).unwrap().len() <= MAX_INLINE_ACTION_ID_BYTES);
        for (index, action_id) in listed.iter().enumerate() {
            assert_eq!(action_id, &json!(actions.ids[index]));
        }
        assert_eq!(envelope["completedActionCount"], json!(9_000));
        let expected = canonical_digest(
            COMPLETED_ACTIONS_DOMAIN,
            &json!({"ids": &*actions.ids, "omitted": []}),
        )
        .unwrap();
        assert_eq!(envelope["completedActionIdsSha256"], json!(expected));

        let mut again = json!({});
        actions.seal_into(&mut again);
        assert_eq!(again["completedActionIdsSha256"], json!(expected));
        assert_eq!(again["completedActionIds"], envelope["completedActionIds"]);
    }

    #[test]
    fn a_parent_keeps_the_count_and_digest_of_a_truncated_child_across_nested_boundaries() {
        let child = many("child_", 9_000);
        let mut sealed_child = json!({});
        child.seal_into(&mut sealed_child);
        let received = ActionIds::open(&sealed_child).unwrap();
        assert!(!received.is_empty());
        assert_eq!(received.count(), 9_000);

        let mut parent = action_ids(["act_parent"]);
        parent.extend(&received);
        parent.extend(&received);
        assert_eq!(parent.count(), 9_001);
        assert_eq!(parent.omitted.len(), 1);
        assert_eq!(parent.omitted[0].sha256, child.digest());

        let sibling = many("sibling_", 9_000);
        let mut sealed_sibling = json!({});
        sibling.seal_into(&mut sealed_sibling);
        parent.extend(&ActionIds::open(&sealed_sibling).unwrap());
        assert_eq!(parent.count(), 18_001);

        let mut sealed_parent = json!({});
        parent.seal_into(&mut sealed_parent);
        assert!(
            serde_json::to_vec(&sealed_parent).unwrap().len() < MAX_INLINE_ACTION_ID_BYTES + 512
        );
        assert_eq!(sealed_parent["completedActionCount"], json!(18_001));
        let expected = canonical_digest(
            COMPLETED_ACTIONS_DOMAIN,
            &json!({"ids": &*parent.ids, "omitted": [
                {"count": parent.omitted[0].count, "sha256": child.digest()},
                {"count": parent.omitted[1].count, "sha256": sibling.digest()},
            ]}),
        )
        .unwrap();
        assert_eq!(sealed_parent["completedActionIdsSha256"], json!(expected));
        assert_eq!(sealed_parent["completedActionIds"][0], json!("act_parent"));

        let root = ActionIds::open(&sealed_parent).unwrap();
        assert_eq!(root.count(), 18_001);
        assert_eq!(root.first().map(String::as_str), Some("act_parent"));
    }

    #[test]
    fn digests_are_canonical_json_past_the_canonical_value_limit_and_dedup_stays_linear() {
        use flows_kernel::canonical::CANONICAL_MAX_VALUES;
        use std::time::{Duration, Instant};

        let mixed = ActionIds::from(vec![
            "b\u{e9}ta".to_owned(),
            "quote\"and\\slash".to_owned(),
            "line\nbreak\u{1}".to_owned(),
            "\u{1f600}".to_owned(),
        ]);
        assert_eq!(
            mixed.digest(),
            canonical_digest(
                COMPLETED_ACTIONS_DOMAIN,
                &json!({"ids": &*mixed.ids, "omitted": []})
            )
            .unwrap()
        );

        let records = Compensations::from(vec![
            Compensation {
                action_id: "act_2".into(),
                receipt_id: None,
                status: "unconfirmed".into(),
            },
            Compensation {
                action_id: "act_1".into(),
                receipt_id: Some("rcpt_1".into()),
                status: "unknown".into(),
            },
        ]);
        assert_eq!(
            records.digest(),
            canonical_digest(
                COMPENSATIONS_DOMAIN,
                &json!({"omitted": [], "records": [
                    {"status":"unconfirmed","receiptId":null,"actionId":"act_2"},
                    {"receiptId":"rcpt_1","status":"unknown","actionId":"act_1"},
                ]})
            )
            .unwrap()
        );

        let count = CANONICAL_MAX_VALUES + 50_000;
        let started = Instant::now();
        let mut huge = ActionIds::default();
        for index in 0..count {
            huge.insert(&format!("act_{index}"));
        }
        let mut merged = huge.clone();
        merged.extend(&huge);
        assert!(started.elapsed() < Duration::from_secs(20));
        assert_eq!(merged.count(), count as u64);
        assert_eq!(merged.ids.len(), count);
        assert_eq!(merged.ids[0], "act_0");
        assert_eq!(merged.ids[count - 1], format!("act_{}", count - 1));
        assert!(
            canonical_digest(
                COMPLETED_ACTIONS_DOMAIN,
                &json!({"ids": &*merged.ids, "omitted": []})
            )
            .is_err()
        );
        let mut whole = String::from("{\"ids\":[");
        for (index, action_id) in merged.ids.iter().enumerate() {
            if index != 0 {
                whole.push(',');
            }
            whole.push_str(&canonicalize_json(&json!(action_id)).unwrap());
        }
        whole.push_str("],\"omitted\":[]}");
        let expected = hex::encode(
            Sha256::new()
                .chain_update(COMPLETED_ACTIONS_DOMAIN.as_bytes())
                .chain_update([0])
                .chain_update(whole.as_bytes())
                .finalize(),
        );
        assert_eq!(merged.digest(), expected);
        assert_eq!(merged.digest(), huge.digest());
    }

    #[test]
    fn a_sealed_envelope_with_inconsistent_evidence_is_rejected() {
        let digest = "a".repeat(64);
        for malformed in [
            json!({"completedActionIds":["act_1"],"completedActionCount":2}),
            json!({"completedActionIds":["act_1"],"completedActionIdsSha256":digest}),
            json!({"completedActionIds":["act_1","act_2"],"completedActionCount":1,
                "completedActionIdsSha256":digest}),
            json!({"completedActionIds":["act_1"],"completedActionCount":2,
                "completedActionIdsSha256":"A".repeat(64)}),
            json!({"completedActionIds":["act_1"],"completedActionCount":2,
                "completedActionIdsSha256":"abc"}),
        ] {
            assert_eq!(ActionIds::open(&malformed), None, "{malformed}");
        }
    }
}
