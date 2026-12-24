use flows_worker::ledger::{WarrantClaims, sign_warrant};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

use crate::ledger::{AGENT, Ledger, now};
use flows_worker::ledger::ReceiptRecord;

impl Ledger {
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

    pub fn proposed_action(&self, key: &str) -> Option<String> {
        self.store
            .lock()
            .unwrap()
            .proposals
            .get(key)
            .map(|(id, _)| id.clone())
    }

    pub fn attempts(&self, id: &str) -> usize {
        self.store.lock().unwrap().actions[id].completion_attempts
    }

    pub fn verifications(&self, id: &str) -> usize {
        self.store.lock().unwrap().actions[id].verifications
    }
}
