use serde_json::{Value, json};

use crate::ledger::Ledger;

impl Ledger {
    pub fn reject(&self, id: &str) -> Value {
        let mut store = self.store.lock().unwrap();
        let action = store.actions.get_mut(id).unwrap();
        assert_eq!(action.snapshot.status, "pending_approval");
        action.snapshot.status = "denied".into();
        let receipt = store.append(id, "action.declined", json!({"verdict":"decline"}));
        json!({"actionId":id, "decision":"rejected", "receiptId":receipt.id})
    }

    pub fn ttl(&self, id: &str) -> Option<u64> {
        self.store
            .lock()
            .unwrap()
            .al_receipts
            .iter()
            .find(|r| r.action_id.as_deref() == Some(id) && r.verb == "action.proposed")
            .and_then(|r| r.body["expiresInSeconds"].as_u64())
    }
}
