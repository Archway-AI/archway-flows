use std::{ops::Range, time::Duration};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use flows_kernel::canonical::{CanonicalError, canonical_digest, canonicalize_json};
use hmac::{Hmac, Mac};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Debug, Error)]
pub enum LedgerError {
    #[error("ledger secret must be at least 32 bytes")]
    SecretTooShort,
    #[error(transparent)]
    Canonical(#[from] CanonicalError),
    #[error(transparent)]
    Claims(#[from] WarrantVerifyError),
    #[error("ledger request failed")]
    Http(#[from] reqwest::Error),
    #[error("ledger refused request (HTTP {0})")]
    Refused(StatusCode),
    #[error("invalid ledger response")]
    Response,
    #[error("invalid action id")]
    InvalidActionId,
    #[error("action ledger is not configured")]
    Unconfigured,
}

fn mac(secret: &str) -> Result<Hmac<Sha256>, LedgerError> {
    if secret.len() < 32 {
        return Err(LedgerError::SecretTooShort);
    }
    Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| LedgerError::SecretTooShort)
}

pub fn derive_subject_pepper(master_secret: &str) -> Result<String, LedgerError> {
    let mut signer = mac(master_secret)?;
    signer.update(b"archway.action-ledger.subject-pepper.v1");
    Ok(hex::encode(signer.finalize().into_bytes()))
}

pub fn subject_ref(
    master_secret: &str,
    org_id: &str,
    raw_subject: &str,
) -> Result<String, LedgerError> {
    let mut signer = mac(&derive_subject_pepper(master_secret)?)?;
    let data = json!({"orgId": org_id, "subject": raw_subject});
    signer.update(b"action_ledger.subject_ref.v1\0");
    signer.update(canonicalize_json(&data)?.as_bytes());
    Ok(format!(
        "subj_{}",
        hex::encode(&signer.finalize().into_bytes()[..16])
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WarrantClaims {
    pub warrant_id: String,
    pub action_id: String,
    pub org_id: String,
    pub agent_id: String,
    pub action: String,
    pub payload_sha256: String,
    pub issued_at: String,
    pub expires_at: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
#[error("{reason}")]
pub struct WarrantVerifyError {
    pub reason: &'static str,
}

fn invalid(reason: &'static str) -> WarrantVerifyError {
    WarrantVerifyError { reason }
}

impl WarrantClaims {
    fn validate(&self) -> Result<Range<OffsetDateTime>, WarrantVerifyError> {
        for (value, reason) in [
            (&self.warrant_id, "missing_warrantId"),
            (&self.action_id, "missing_actionId"),
            (&self.org_id, "missing_orgId"),
            (&self.agent_id, "missing_agentId"),
            (&self.action, "missing_action"),
            (&self.payload_sha256, "missing_payloadSha256"),
            (&self.issued_at, "missing_issuedAt"),
            (&self.expires_at, "missing_expiresAt"),
        ] {
            if value.is_empty() {
                return Err(invalid(reason));
            }
        }
        if self.payload_sha256.len() != 64
            || !self
                .payload_sha256
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(invalid("invalid_payload_sha256"));
        }
        let issued_at = OffsetDateTime::parse(&self.issued_at, &Rfc3339)
            .map_err(|_| invalid("invalid_issued_at"))?;
        let expires_at = OffsetDateTime::parse(&self.expires_at, &Rfc3339)
            .map_err(|_| invalid("invalid_expires_at"))?;
        if issued_at >= expires_at {
            return Err(invalid("invalid_warrant_window"));
        }
        Ok(issued_at..expires_at)
    }
}

pub fn sign_warrant(claims: &WarrantClaims, secret: &str) -> Result<String, LedgerError> {
    let mut signer = mac(secret)?;
    claims.validate()?;
    let encoded = URL_SAFE_NO_PAD.encode(canonicalize_json(&json!(claims))?);
    let body = format!("war_v1.{encoded}");
    signer.update(body.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(signer.finalize().into_bytes());
    Ok(format!("{body}.{signature}"))
}

fn token_parts(token: &str) -> Result<(&str, &str), WarrantVerifyError> {
    token
        .strip_prefix("war_v1.")
        .and_then(|s| s.split_once('.'))
        .filter(|(payload, sig)| !payload.is_empty() && !sig.is_empty() && !sig.contains('.'))
        .ok_or_else(|| invalid("malformed_warrant"))
}

fn parse_payload(
    encoded: &str,
) -> Result<(WarrantClaims, Range<OffsetDateTime>), WarrantVerifyError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| invalid("invalid_payload_json"))?;
    if bytes.trim_ascii_start().starts_with(b"[") {
        return Err(invalid("invalid_payload_shape"));
    }
    let claims: WarrantClaims = serde_json::from_slice(&bytes).map_err(|e| {
        if e.is_data() {
            invalid("invalid_payload_shape")
        } else {
            invalid("invalid_payload_json")
        }
    })?;
    let window = claims.validate()?;
    Ok((claims, window))
}

/// For workflow metadata only. The activity must verify the token online before any write.
pub fn decode_unverified_claims(token: &str) -> Result<WarrantClaims, WarrantVerifyError> {
    let (encoded, _) = token_parts(token)?;
    parse_payload(encoded).map(|(claims, _)| claims)
}

#[derive(Serialize, Deserialize)]
pub(crate) struct WarrantReference {
    pub claims: WarrantClaims,
    pub sha256: String,
}

pub(crate) const STANDALONE_ACTION_PREFIX: &str = "local_act_";
pub(crate) const STANDALONE_WARRANT_AGENT_ID: &str = "archway-flows-standalone";

pub fn derive_standalone_approval_secret(internal_secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"archway-flows-standalone-warrant-v1:");
    hasher.update(internal_secret.as_bytes());
    hex::encode(hasher.finalize())
}

pub(crate) fn warrant_digest(token: &str) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(token.as_bytes())))
}

pub(crate) fn warrant_reference(raw: Value) -> Value {
    let Some(token) = raw.as_str().or_else(|| raw.get("token")?.as_str()) else {
        return Value::Bool(false);
    };
    let Ok(claims) = decode_unverified_claims(token) else {
        return Value::Bool(false);
    };
    for (key, expected) in [
        ("orgId", &claims.org_id),
        ("actionId", &claims.action_id),
        ("warrantId", &claims.warrant_id),
        ("payloadSha256", &claims.payload_sha256),
    ] {
        if raw.get(key).is_some_and(|s| s != expected) {
            return Value::Bool(false);
        }
    }
    json!(WarrantReference {
        claims,
        sha256: warrant_digest(token)
    })
}

pub fn verify_warrant_token(
    token: &str,
    secret: &str,
    now_rfc3339: &str,
    expected_org_id: Option<&str>,
    expected_agent_id: Option<&str>,
    expected_payload_sha256: Option<&str>,
) -> Result<WarrantClaims, WarrantVerifyError> {
    let mut verifier = mac(secret).map_err(|_| invalid("invalid_secret"))?;
    let (encoded, signature) = token_parts(token)?;
    let provided = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| invalid("invalid_signature"))?;
    verifier.update(b"war_v1.");
    verifier.update(encoded.as_bytes());
    verifier
        .verify_slice(&provided)
        .map_err(|_| invalid("invalid_signature"))?;

    let (claims, window) = parse_payload(encoded)?;
    let now = OffsetDateTime::parse(now_rfc3339, &Rfc3339).map_err(|_| invalid("invalid_now"))?;
    if now < window.start {
        return Err(invalid("warrant_not_yet_valid"));
    }
    if now >= window.end {
        return Err(invalid("warrant_expired"));
    }
    if expected_org_id.is_some_and(|s| s != claims.org_id) {
        return Err(invalid("org_mismatch"));
    }
    if expected_agent_id.is_some_and(|s| s != claims.agent_id) {
        return Err(invalid("agent_id_mismatch"));
    }
    if expected_payload_sha256.is_some_and(|s| s != claims.payload_sha256) {
        return Err(invalid("payload_digest_mismatch"));
    }
    Ok(claims)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRecord {
    pub id: String,
    pub org_id: String,
    pub seq: u64,
    pub verb: String,
    pub action_id: Option<String>,
    pub actor_type: String,
    pub actor_id: String,
    pub payload_sha256: Option<String>,
    pub subject_ref: Option<String>,
    pub body_digest: String,
    pub body: Value,
    pub created_at: String,
    pub prev_hash: String,
    pub hash: String,
}

pub fn compute_receipt_body_digest(body: &Value) -> Result<String, CanonicalError> {
    canonical_digest("action_ledger.receipt_body.v1", body)
}

pub fn compute_receipt_hash(receipt: &ReceiptRecord) -> Result<String, CanonicalError> {
    canonical_digest(
        "action_ledger.receipt_envelope.v1",
        &json!({
            "id": receipt.id,
            "orgId": receipt.org_id,
            "seq": receipt.seq,
            "verb": receipt.verb,
            "actionId": receipt.action_id,
            "actorType": receipt.actor_type,
            "actorId": receipt.actor_id,
            "payloadSha256": receipt.payload_sha256,
            "subjectRef": receipt.subject_ref,
            "bodyDigest": receipt.body_digest,
            "createdAt": receipt.created_at,
            "prevHash": receipt.prev_hash,
        }),
    )
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptChainSummary {
    pub head_seq: u64,
    pub head_hash: String,
}

#[derive(Debug, Error)]
#[error("{reason}")]
pub struct ReceiptChainError {
    pub index: usize,
    pub seq: u64,
    pub reason: String,
}

pub fn verify_receipt_chain(
    org_id: &str,
    receipts: &[ReceiptRecord],
) -> Result<ReceiptChainSummary, ReceiptChainError> {
    let genesis = "0".repeat(64);
    let mut previous = &genesis;
    for (index, receipt) in receipts.iter().enumerate() {
        let expected = index as u64 + 1;
        let error = |reason| ReceiptChainError {
            index,
            seq: receipt.seq,
            reason,
        };
        let canonical_error = |e: CanonicalError| error(format!("canonicalization_error:{e}"));
        if receipt.org_id != org_id {
            return Err(error(format!("org_mismatch:{}!={org_id}", receipt.org_id)));
        }
        if receipt.seq != expected {
            return Err(error(format!("seq_gap:expected_{expected}")));
        }
        if receipt.prev_hash != *previous {
            return Err(error("prev_hash_mismatch".into()));
        }
        if compute_receipt_body_digest(&receipt.body).map_err(canonical_error)?
            != receipt.body_digest
        {
            return Err(error("body_digest_mismatch".into()));
        }
        if compute_receipt_hash(receipt).map_err(canonical_error)? != receipt.hash {
            return Err(error("envelope_hash_mismatch".into()));
        }
        previous = &receipt.hash;
    }
    Ok(ReceiptChainSummary {
        head_seq: receipts.len() as u64,
        head_hash: previous.clone(),
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionSnapshot {
    pub id: String,
    pub org_id: String,
    pub action: String,
    pub payload_sha256: String,
    pub status: String,
    pub approval_url: String,
}

#[derive(Serialize, Deserialize)]
pub struct ProposeActionResponse {
    pub action: ActionSnapshot,
    pub warrant: Option<String>,
    pub receipt: ReceiptRecord,
    pub replayed: bool,
}

#[derive(Serialize, Deserialize)]
pub struct ActionDetailResponse {
    pub action: ActionSnapshot,
    pub warrant: Option<String>,
    pub receipts: Vec<ReceiptRecord>,
}

impl ActionDetailResponse {
    pub(crate) fn resolve_warrant(
        self,
        org: &str,
        action_id: &str,
        reference: &str,
    ) -> Result<String, LedgerError> {
        let token = self.warrant.ok_or(LedgerError::Response)?;
        let claims = decode_unverified_claims(&token)?;
        if self.action.org_id != org
            || self.action.id != action_id
            || claims.org_id != org
            || claims.action_id != action_id
            || claims.payload_sha256 != self.action.payload_sha256
            || warrant_digest(&token) != reference
        {
            return Err(LedgerError::Response);
        }
        Ok(token)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedWarrant {
    pub ok: bool,
    #[serde(default, alias = "org_id")]
    pub org_id: Option<String>,
    pub action_id: String,
    pub warrant_id: String,
    pub payload_sha256: String,
}

#[derive(Serialize, Deserialize)]
pub struct CompleteResponse {
    pub action: ActionSnapshot,
    pub receipt: ReceiptRecord,
}

#[derive(Clone)]
pub struct ActionLedgerClient {
    client: Client,
    base_url: String,
    bearer: String,
}

impl ActionLedgerClient {
    /// Build an optional Action Ledger client. Returns `Ok(None)` when both URL and bearer
    /// token are empty so self-hosted/OSS workers can boot cleanly without Action Ledger,
    /// and fails closed if only one of the two settings is configured.
    pub fn from_optional(url: &str, bearer: &str) -> Result<Option<Self>, LedgerError> {
        let url = url.trim();
        let bearer = bearer.trim();
        match (url.is_empty(), bearer.is_empty()) {
            (true, true) => Ok(None),
            (false, false) => Self::new(url, bearer).map(Some),
            _ => Err(LedgerError::Unconfigured),
        }
    }

    pub fn new(url: &str, bearer: &str) -> Result<Self, LedgerError> {
        crate::init_crypto_provider();
        Ok(Self {
            client: Client::builder()
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .pool_max_idle_per_host(32)
                .tcp_nodelay(true)
                .build()?,
            base_url: url.trim_end_matches('/').to_owned(),
            bearer: bearer.to_owned(),
        })
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}/v1/{path}", self.base_url))
            .bearer_auth(&self.bearer)
    }

    fn action_request(
        &self,
        method: Method,
        id: &str,
        suffix: &str,
    ) -> Result<RequestBuilder, LedgerError> {
        if id.is_empty()
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(LedgerError::InvalidActionId);
        }
        Ok(self.request(method, &format!("actions/{id}{suffix}")))
    }

    async fn send<T: serde::de::DeserializeOwned>(
        request: RequestBuilder,
    ) -> Result<T, LedgerError> {
        let response = request.send().await?;
        if response.status() != StatusCode::OK {
            return Err(LedgerError::Refused(response.status()));
        }
        Ok(response.json().await?)
    }

    pub async fn propose_action(
        &self,
        spec: &Value,
        key: &str,
    ) -> Result<ProposeActionResponse, LedgerError> {
        let response = self
            .request(Method::POST, "actions")
            .header("Idempotency-Key", key)
            .json(spec)
            .send()
            .await?;
        let status = response.status();
        match status {
            StatusCode::OK | StatusCode::ACCEPTED => Ok(response.json().await?),
            StatusCode::FORBIDDEN => {
                let proposal: ProposeActionResponse = response
                    .json()
                    .await
                    .map_err(|_| LedgerError::Refused(status))?;
                if proposal.action.status != "denied" || proposal.action.id.is_empty() {
                    return Err(LedgerError::Refused(status));
                }
                Ok(proposal)
            }
            _ => Err(LedgerError::Refused(status)),
        }
    }

    pub async fn get_action(&self, id: &str) -> Result<ActionDetailResponse, LedgerError> {
        Self::send(self.action_request(Method::GET, id, "")?).await
    }

    pub(crate) async fn resolve_warrant(
        &self,
        org_id: &str,
        action_id: &str,
        reference: &str,
    ) -> Result<String, LedgerError> {
        if !reference.starts_with("sha256:") {
            // Activities scheduled before the upgrade already carry the warrant.
            return Ok(reference.to_owned());
        }
        let detail = self.get_action(action_id).await?;
        detail.resolve_warrant(org_id, action_id, reference)
    }

    pub async fn verify_warrant(&self, token: &str) -> Result<VerifiedWarrant, LedgerError> {
        let verified: VerifiedWarrant = Self::send(
            self.request(Method::POST, "warrants/verify")
                .json(&json!({"warrant":token})),
        )
        .await?;
        if !verified.ok {
            return Err(LedgerError::Response);
        }
        Ok(verified)
    }

    pub async fn complete(&self, id: &str, body: &Value) -> Result<CompleteResponse, LedgerError> {
        Self::send(
            self.action_request(Method::POST, id, "/complete")?
                .json(body),
        )
        .await
    }

    pub async fn list_receipts(&self) -> Result<Vec<ReceiptRecord>, LedgerError> {
        #[derive(Deserialize)]
        struct Page {
            receipts: Vec<ReceiptRecord>,
        }
        const LIMIT: usize = 500;
        let mut receipts = Vec::new();
        let mut after = 0;
        loop {
            let page: Page = Self::send(self.request(
                Method::GET,
                &format!("receipts?afterSeq={after}&limit={LIMIT}"),
            ))
            .await?;
            let count = page.receipts.len();
            receipts.extend(page.receipts);
            if count < LIMIT {
                return Ok(receipts);
            }
            let last = receipts.last().ok_or(LedgerError::Response)?.seq;
            if last <= after {
                return Err(LedgerError::Response);
            }
            after = last;
        }
    }
}

#[cfg(test)]
pub(crate) fn conformance_vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../tests/conformance/action-ledger-vectors.json"
    ))
    .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_require_the_original_grant_and_tenant() {
        let valid = &conformance_vectors()["warrants"]["valid"];
        let reference = warrant_reference(valid["expectedToken"].clone());
        assert!(!reference.to_string().contains("war_v1."));
        let reference: WarrantReference = serde_json::from_value(reference).unwrap();
        let claims = reference.claims;
        let detail = || ActionDetailResponse {
            action: ActionSnapshot {
                org_id: claims.org_id.clone(),
                id: claims.action_id.clone(),
                action: claims.action.clone(),
                payload_sha256: claims.payload_sha256.clone(),
                status: "approved".into(),
                approval_url: String::new(),
            },
            warrant: Some(valid["expectedToken"].as_str().unwrap().to_owned()),
            receipts: vec![],
        };
        let resolve = |org, digest| detail().resolve_warrant(org, &claims.action_id, digest);
        assert!(resolve(&claims.org_id, &reference.sha256).is_ok());
        assert!(resolve("other", &reference.sha256).is_err());
        assert!(resolve(&claims.org_id, &warrant_digest("substitution")).is_err());
    }

    #[test]
    fn warrant_window_is_nonempty_and_half_open() {
        let vectors = conformance_vectors();
        let data = &vectors["warrants"];
        let secret = data["secret"].as_str().unwrap();
        let mut claims: WarrantClaims =
            serde_json::from_value(data["valid"]["claims"].clone()).unwrap();
        let token = sign_warrant(&claims, secret).unwrap();
        let verify =
            |token: &str, now: &str| verify_warrant_token(token, secret, now, None, None, None);
        assert_eq!(
            verify(&token, "2026-12-13T11:59:59.999Z")
                .unwrap_err()
                .reason,
            "warrant_not_yet_valid"
        );
        assert_eq!(verify(&token, &claims.issued_at).unwrap(), claims);
        assert_eq!(
            verify(&token, &claims.expires_at).unwrap_err().reason,
            "warrant_expired"
        );

        for issued_at in [claims.expires_at.clone(), "2026-12-13T12:16:00Z".into()] {
            claims.issued_at = issued_at;
            assert_eq!(
                claims.validate().unwrap_err().reason,
                "invalid_warrant_window"
            );
            let body = format!(
                "war_v1.{}",
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
            );
            let mut signer = mac(secret).unwrap();
            signer.update(body.as_bytes());
            let token = format!(
                "{body}.{}",
                URL_SAFE_NO_PAD.encode(signer.finalize().into_bytes())
            );
            assert_eq!(
                verify(&token, &claims.issued_at).unwrap_err().reason,
                "invalid_warrant_window"
            );
        }
    }

    #[test]
    fn from_optional_allows_omitted_and_rejects_half_configured() {
        assert!(ActionLedgerClient::from_optional("", "").unwrap().is_none());
        assert!(
            ActionLedgerClient::from_optional("   ", "  ")
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            ActionLedgerClient::from_optional("https://ledger.example", ""),
            Err(LedgerError::Unconfigured)
        ));
        assert!(matches!(
            ActionLedgerClient::from_optional("", "tok_secret"),
            Err(LedgerError::Unconfigured)
        ));
        assert!(
            ActionLedgerClient::from_optional("https://ledger.example", "tok_secret")
                .unwrap()
                .is_some()
        );
    }
}
