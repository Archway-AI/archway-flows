use crate::ledger::Ledger;

impl Ledger {
    pub fn set_kill_switch(&self, enabled: bool) {
        self.store.lock().unwrap().killed = enabled;
    }

    pub fn reject_recheck(&self, id: &str, refuse_completion: bool) {
        let mut store = self.store.lock().unwrap();
        let action = store.actions.get_mut(id).unwrap();
        action.reject_recheck = true;
        action.refuse_completion = refuse_completion;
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
}
