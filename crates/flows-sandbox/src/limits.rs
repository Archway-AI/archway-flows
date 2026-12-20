use crate::SandboxError;
use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_FUEL: u64 = 500_000;
pub const HARD_MAX_FUEL: u64 = 5_000_000;
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 4 * 1024 * 1024;
pub const HARD_MAX_MEMORY_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_TIMEOUT_MS: u64 = 250;
pub const HARD_MAX_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_MAX_MODULE_BYTES: usize = 512 * 1024;
pub const HARD_MAX_MODULE_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_MAX_INPUT_BYTES: usize = 256 * 1024;
pub const HARD_MAX_INPUT_BYTES: usize = 1024 * 1024;
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 256 * 1024;
pub const HARD_MAX_OUTPUT_BYTES: usize = 1024 * 1024;
pub const DEFAULT_MAX_TABLES: usize = 1;
pub const HARD_MAX_TABLES: usize = 1;
pub const DEFAULT_MAX_INSTANCES: usize = 1;
pub const HARD_MAX_INSTANCES: usize = 1;
pub const DEFAULT_MAX_TABLE_ELEMENTS: usize = 1024;
pub const HARD_MAX_TABLE_ELEMENTS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxLimits {
    pub max_fuel: u64,
    pub max_memory_bytes: usize,
    pub timeout_ms: u64,
    pub max_module_bytes: usize,
    pub max_input_bytes: usize,
    pub max_output_bytes: usize,
    pub max_tables: usize,
    pub max_instances: usize,
    pub max_table_elements: usize,
}

impl Default for SandboxLimits {
    fn default() -> Self {
        Self {
            max_fuel: DEFAULT_MAX_FUEL,
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_module_bytes: DEFAULT_MAX_MODULE_BYTES,
            max_input_bytes: DEFAULT_MAX_INPUT_BYTES,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            max_tables: DEFAULT_MAX_TABLES,
            max_instances: DEFAULT_MAX_INSTANCES,
            max_table_elements: DEFAULT_MAX_TABLE_ELEMENTS,
        }
    }
}

impl SandboxLimits {
    pub fn validate(&self) -> Result<(), SandboxError> {
        if !(1..=HARD_MAX_FUEL).contains(&self.max_fuel)
            || !(1..=HARD_MAX_MEMORY_BYTES).contains(&self.max_memory_bytes)
            || !(1..=HARD_MAX_TIMEOUT_MS).contains(&self.timeout_ms)
            || !(1..=HARD_MAX_MODULE_BYTES).contains(&self.max_module_bytes)
            || !(1..=HARD_MAX_INPUT_BYTES).contains(&self.max_input_bytes)
            || !(1..=HARD_MAX_OUTPUT_BYTES).contains(&self.max_output_bytes)
            || !(1..=HARD_MAX_TABLES).contains(&self.max_tables)
            || !(1..=HARD_MAX_INSTANCES).contains(&self.max_instances)
            || !(1..=HARD_MAX_TABLE_ELEMENTS).contains(&self.max_table_elements)
        {
            return Err(SandboxError::InvalidLimits);
        }
        Ok(())
    }
}
