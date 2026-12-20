use crate::{SandboxError, SandboxLimits};
use wasmi::{
    ResourceLimiter, StoreLimits, StoreLimitsBuilder, TrapCode,
    errors::{LimiterError, MemoryError, TableError},
};

pub(crate) struct Limiter {
    inner: StoreLimits,
    memory_limit_exceeded: bool,
}

impl Limiter {
    pub(crate) fn new(limits: &SandboxLimits) -> Self {
        let inner = StoreLimitsBuilder::new()
            .memory_size(limits.max_memory_bytes)
            .table_elements(limits.max_table_elements)
            .instances(limits.max_instances)
            .tables(limits.max_tables)
            .memories(1)
            .trap_on_grow_failure(true)
            .build();
        Self {
            inner,
            memory_limit_exceeded: false,
        }
    }

    pub(crate) fn trap(&self) -> SandboxError {
        if self.memory_limit_exceeded {
            SandboxError::MemoryLimitExceeded
        } else {
            SandboxError::Trap
        }
    }

    pub(crate) fn error(&self, error: wasmi::Error) -> SandboxError {
        if error.as_trap_code() == Some(TrapCode::OutOfFuel) {
            SandboxError::OutOfFuel
        } else {
            self.trap()
        }
    }
}

impl ResourceLimiter for Limiter {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool, LimiterError> {
        let decision = self.inner.memory_growing(current, desired, maximum);
        if !matches!(decision, Ok(true)) {
            self.memory_limit_exceeded = true;
        }
        decision
    }

    fn memory_grow_failed(&mut self, error: &MemoryError) -> Result<(), LimiterError> {
        // A legal grow may cost more than one slice. Converting this to a
        // limiter trap would prevent the interpreter from resuming it.
        if matches!(error, MemoryError::OutOfFuel { .. }) {
            return Ok(());
        }
        self.memory_limit_exceeded = true;
        self.inner.memory_grow_failed(error)
    }

    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool, LimiterError> {
        self.inner.table_growing(current, desired, maximum)
    }

    fn table_grow_failed(&mut self, error: &TableError) -> Result<(), LimiterError> {
        self.inner.table_grow_failed(error)
    }

    fn instances(&self) -> usize {
        self.inner.instances()
    }
    fn memories(&self) -> usize {
        self.inner.memories()
    }
    fn tables(&self) -> usize {
        self.inner.tables()
    }
}
