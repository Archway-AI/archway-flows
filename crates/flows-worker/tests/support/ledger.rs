use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use flows_kernel::canonical::canonical_digest;
use flows_worker::ledger::{
    ActionDetailResponse, ActionSnapshot, CompleteResponse, ProposeActionResponse, ReceiptRecord,
    VerifiedWarrant, WarrantClaims, compute_receipt_body_digest, compute_receipt_hash,
    sign_warrant, subject_ref, verify_receipt_chain, verify_warrant_token,
};
use serde::Deserialize;
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

const AGENT: &str = "flows-worker";

struct Action {
    snapshot: ActionSnapshot,
    subject_ref: Option<String>,
    warrant: Option<String>,
    verifications: usize,
    expires_in_seconds: Option<u64>,
    reject_recheck: bool,
    refuse_completion: bool,
    transient_failures: usize,
    completion_attempts: usize,
}

#[derive(Default)]
struct Store {
    actions: BTreeMap<String, Action>,
    proposals: BTreeMap<String, (String, String)>,
    al_receipts: Vec<ReceiptRecord>,
    killed: bool,
}

impl Store {
    fn append(&mut self, id: &str, verb: &str, body: Value) -> ReceiptRecord {
        let action = &self.actions[id];
        let (actor_type, actor_id) = match verb {
            "action.approved" | "action.declined" => ("human", "reviewer"),
            "action.warrant_issued" | "action.denied" => ("system", "ledger"),
            _ => ("agent", AGENT),
        };
        let mut receipt = ReceiptRecord {
            id: format!("rcpt_{}", Uuid::new_v4()),
            org_id: action.snapshot.org_id.clone(),
            seq: self.al_receipts.len() as u64 + 1,
            verb: verb.into(),
            action_id: Some(id.into()),
            actor_type: actor_type.into(),
            actor_id: actor_id.into(),
            payload_sha256: Some(action.snapshot.payload_sha256.clone()),
            subject_ref: action.subject_ref.clone(),
            body_digest: compute_receipt_body_digest(&body).unwrap(),
            body,
            created_at: now(),
            prev_hash: self
                .al_receipts
                .last()
                .map_or_else(|| "0".repeat(64), |r| r.hash.clone()),
            hash: String::new(),
        };
        receipt.hash = compute_receipt_hash(&receipt).unwrap();
        self.al_receipts.push(receipt.clone());
        receipt
    }
}

fn now() -> String {
    OffsetDateTime::now_utc().format(&Rfc3339).unwrap()
}

#[derive(Clone)]
pub struct Ledger {
    org_id: String,
    authorization: String,
    signing_key: String,
    store: Arc<Mutex<Store>>,
}

impl Ledger {
    pub fn new(org_id: &str, bearer: &str) -> Self {
        Self {
            org_id: org_id.into(),
            authorization: format!("Bearer {bearer}"),
            signing_key: Uuid::new_v4().to_string(),
            store: Arc::default(),
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/v1/actions", post(propose))
            .route("/v1/actions/{id}", get(detail))
            .route("/v1/warrants/verify", post(verify))
            .route("/v1/actions/{id}/complete", post(complete))
            .route("/v1/receipts", get(receipts))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    pub fn approve(&self, id: &str) -> Value {
        self.approve_for_org(id, &self.org_id)
    }

    pub fn approve_for_org(&self, id: &str, org: &str) -> Value {
        let mut store = self.store.lock().unwrap();
        assert!(!store.killed);
        let action = store.actions.get_mut(id).unwrap();
        assert_eq!(action.snapshot.status, "pending_approval");
        let claims = WarrantClaims {
            warrant_id: format!("war_{}", Uuid::new_v4()),
            action_id: id.into(),
            org_id: org.into(),
            agent_id: AGENT.into(),
            action: action.snapshot.action.clone(),
            payload_sha256: action.snapshot.payload_sha256.clone(),
            issued_at: now(),
            expires_at: (OffsetDateTime::now_utc() + Duration::minutes(15))
                .format(&Rfc3339)
                .unwrap(),
        };
        let token = sign_warrant(&claims, &self.signing_key).unwrap();
        action.snapshot.status = "approved".into();
        action.warrant = Some(token.clone());
        store.append(id, "action.approved", json!({"verdict":"approve"}));
        let receipt = store.append(id, "action.warrant_issued", json!({
            "warrantId": claims.warrant_id, "expiresAt": claims.expires_at, "mode":"human_approved"
        }));
        json!({"actionId":id, "decision":"approved", "warrant":token, "receiptId":receipt.id})
    }

    pub fn reject(&self, id: &str) -> Value {
        let mut store = self.store.lock().unwrap();
        let action = store.actions.get_mut(id).unwrap();
        assert_eq!(action.snapshot.status, "pending_approval");
        action.snapshot.status = "denied".into();
        let receipt = store.append(id, "action.declined", json!({"verdict":"decline"}));
        json!({"actionId":id, "decision":"rejected", "receiptId":receipt.id})
    }

    pub fn set_kill_switch(&self, enabled: bool) {
        self.store.lock().unwrap().killed = enabled;
    }

    pub fn proposed_action(&self, key: &str) -> Option<String> {
        self.store
            .lock()
            .unwrap()
            .proposals
            .get(key)
            .map(|(id, _)| id.clone())
    }

    pub fn reject_recheck(&self, id: &str, refuse_completion: bool) {
        let mut store = self.store.lock().unwrap();
        let action = store.actions.get_mut(id).unwrap();
        action.reject_recheck = true;
        action.refuse_completion = refuse_completion;
    }

    pub fn completion(&self, id: &str) -> ReceiptRecord {
        self.store
            .lock()
            .unwrap()
            .al_receipts
            .iter()
            .rev()
            .find(|r| r.action_id.as_deref() == Some(id) && r.body.get("outcome").is_some())
            .unwrap()
            .clone()
    }

    pub fn fail_completions(&self, id: &str, count: usize) {
        self.store
            .lock()
            .unwrap()
            .actions
            .get_mut(id)
            .unwrap()
            .transient_failures = count;
    }

    pub fn attempts(&self, id: &str) -> usize {
        self.store.lock().unwrap().actions[id].completion_attempts
    }

    pub fn ttl(&self, id: &str) -> Option<u64> {
        self.store.lock().unwrap().actions[id].expires_in_seconds
    }

    pub fn verifications(&self, id: &str) -> usize {
        self.store.lock().unwrap().actions[id].verifications
    }

    fn claims(&self, token: &str) -> Result<WarrantClaims, StatusCode> {
        verify_warrant_token(
            token,
            &self.signing_key,
            &now(),
            Some(&self.org_id),
            Some(AGENT),
            None,
        )
        .map_err(|_| StatusCode::FORBIDDEN)
    }
}

async fn authenticate(
    State(ledger): State<Ledger>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if request
        .headers()
        .get("authorization")
        .is_none_or(|h| h != ledger.authorization.as_str())
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(request).await)
}

async fn propose(
    State(ledger): State<Ledger>,
    headers: HeaderMap,
    Json(spec): Json<Value>,
) -> Result<(StatusCode, Json<ProposeActionResponse>), StatusCode> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let action = spec["action"].as_str().ok_or(StatusCode::BAD_REQUEST)?;
    if !spec["input"].is_object() || !spec["target"].is_string() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let payload_sha256 = canonical_digest(
        "action_ledger.action_payload.v1",
        &json!({
            "action": action, "target": spec["target"], "input": spec["input"],
            "amountCents": spec["amountCents"], "currency": spec["currency"]
        }),
    )
    .map_err(|_| StatusCode::BAD_REQUEST)?;
    let subject_ref = spec["subject"]
        .as_str()
        .map(|s| subject_ref(&ledger.signing_key, &ledger.org_id, s))
        .transpose()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let digest = canonical_digest(
        "action_ledger.idempotency.v1",
        &json!({
            "action": action, "target": spec["target"], "payloadSha256": payload_sha256,
            "subjectRef": subject_ref, "risk": spec["risk"].as_str().unwrap_or("standard"),
            "requireApproval": spec["requireApproval"].as_bool().unwrap_or(false), "agentId": AGENT
        }),
    )
    .map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut store = ledger.store.lock().unwrap();
    let (id, replayed) = if let Some((id, existing)) = store.proposals.get(key) {
        if *existing != digest {
            return Err(StatusCode::CONFLICT);
        }
        (id.clone(), true)
    } else {
        let id = format!("act_{}", Uuid::new_v4());
        let snapshot = ActionSnapshot {
            id: id.clone(),
            org_id: ledger.org_id.clone(),
            action: action.into(),
            payload_sha256,
            status: if store.killed {
                "denied"
            } else {
                "pending_approval"
            }
            .into(),
            approval_url: format!("http://localhost/review/{id}"),
        };
        store.actions.insert(
            id.clone(),
            Action {
                snapshot,
                subject_ref,
                warrant: None,
                verifications: 0,
                expires_in_seconds: spec["expiresInSeconds"].as_u64(),
                reject_recheck: false,
                refuse_completion: false,
                transient_failures: 0,
                completion_attempts: 0,
            },
        );
        store.proposals.insert(key.to_owned(), (id.clone(), digest));
        store.append(&id, "action.proposed", json!({"action":action}));
        if store.killed {
            store.append(&id, "action.denied", json!({"reason":"kill_switch_active"}));
        }
        (id, false)
    };
    let action = &store.actions[&id];
    let receipt = store
        .al_receipts
        .iter()
        .rev()
        .find(|r| r.action_id.as_ref() == Some(&id))
        .unwrap();
    let status = match action.snapshot.status.as_str() {
        "pending_approval" => StatusCode::ACCEPTED,
        "denied" => StatusCode::FORBIDDEN,
        _ => StatusCode::OK,
    };
    Ok((
        status,
        Json(ProposeActionResponse {
            action: action.snapshot.clone(),
            warrant: action.warrant.clone(),
            receipt: receipt.clone(),
            replayed,
        }),
    ))
}

async fn detail(
    State(ledger): State<Ledger>,
    Path(id): Path<String>,
) -> Result<Json<ActionDetailResponse>, StatusCode> {
    let store = ledger.store.lock().unwrap();
    let action = store.actions.get(&id).ok_or(StatusCode::NOT_FOUND)?;
    let receipts = store
        .al_receipts
        .iter()
        .filter(|r| r.action_id.as_ref() == Some(&id))
        .cloned()
        .collect();
    Ok(Json(ActionDetailResponse {
        action: action.snapshot.clone(),
        warrant: action.warrant.clone(),
        receipts,
    }))
}

#[derive(Deserialize)]
struct Verify {
    warrant: String,
}

async fn verify(
    State(ledger): State<Ledger>,
    Json(input): Json<Verify>,
) -> Result<Json<VerifiedWarrant>, StatusCode> {
    let claims = ledger.claims(&input.warrant)?;
    let mut store = ledger.store.lock().unwrap();
    let killed = store.killed;
    let action = store
        .actions
        .get_mut(&claims.action_id)
        .ok_or(StatusCode::NOT_FOUND)?;
    action.verifications += 1;
    if killed
        || (action.reject_recheck && action.verifications > 1)
        || action.warrant.as_ref() != Some(&input.warrant)
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(VerifiedWarrant {
        ok: true,
        org_id: Some(claims.org_id),
        action_id: claims.action_id,
        warrant_id: claims.warrant_id,
        payload_sha256: claims.payload_sha256,
    }))
}

#[derive(Deserialize)]
struct Complete {
    warrant: String,
    outcome: String,
    #[serde(rename = "errorCode")]
    error_code: Option<String>,
}

async fn complete(
    State(ledger): State<Ledger>,
    Path(id): Path<String>,
    Json(input): Json<Complete>,
) -> Result<Json<CompleteResponse>, StatusCode> {
    let claims = ledger.claims(&input.warrant)?;
    if claims.action_id != id {
        return Err(StatusCode::FORBIDDEN);
    }
    let status = match input.outcome.as_str() {
        "succeeded" => "succeeded",
        "failed" => "failed",
        "unknown" => "outcome_unknown",
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let mut store = ledger.store.lock().unwrap();
    let action = store.actions.get_mut(&id).ok_or(StatusCode::NOT_FOUND)?;
    action.completion_attempts += 1;
    if action.refuse_completion {
        return Err(StatusCode::FORBIDDEN);
    }
    if action.completion_attempts <= action.transient_failures {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    if action.warrant.as_ref() != Some(&input.warrant) {
        return Err(StatusCode::CONFLICT);
    }
    action.warrant = None;
    action.snapshot.status = status.into();
    let action = action.snapshot.clone();
    let receipt = store.append(
        &id,
        &format!("action.{status}"),
        json!({"warrantId":claims.warrant_id,"outcome":input.outcome,"errorCode":input.error_code}),
    );
    Ok(Json(CompleteResponse { action, receipt }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    after_seq: Option<usize>,
    limit: Option<usize>,
}

async fn receipts(State(ledger): State<Ledger>, Query(page): Query<Page>) -> Json<Value> {
    let store = ledger.store.lock().unwrap();
    let records = &store.al_receipts;
    let verification = verify_receipt_chain(&ledger.org_id, records).unwrap();
    let start = page.after_seq.unwrap_or_default().min(records.len());
    let end = (start + page.limit.unwrap_or(200).min(500)).min(records.len());
    Json(json!({"receipts": &records[start..end],"verification":{
        "ok":true, "orgId":ledger.org_id,"count": records.len(), "headSeq": verification.head_seq, "headHash": verification.head_hash, "errors":[]
    }}))
}
