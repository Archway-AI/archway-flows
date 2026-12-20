use crate::{
    ABI_ALLOC_EXPORT, ABI_MEMORY_EXPORT, ABI_RUN_EXPORT, CacheStats, CompiledModuleCache,
    DEFAULT_CACHE_CAPACITY, SandboxError, SandboxLimits, limiter::Limiter,
    validation::parse_output,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use tokio::{sync::Semaphore, time::timeout_at};
use wasmi::{Linker, Module, Store, TypedFunc, TypedResumableCall, WasmParams, WasmResults};

pub const DEFAULT_MAX_CONCURRENCY: usize = 16;
const FUEL_QUANTUM: u64 = 4_096;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SandboxExecutionResult {
    pub output: Value,
    pub fuel_consumed: u64,
    /// Original guest byte count, including any JSON whitespace.
    pub output_bytes: usize,
}

/// Clones share compiled code and execution slots. Each call gets a new store, limiter and budget.
#[derive(Clone)]
pub struct WasmSandbox {
    cache: Arc<CompiledModuleCache>,
    semaphore: Arc<Semaphore>,
}

impl Default for WasmSandbox {
    fn default() -> Self {
        Self::new()
    }
}

impl WasmSandbox {
    pub fn new() -> Self {
        Self::with_cache_capacity(DEFAULT_CACHE_CAPACITY)
    }

    pub fn with_cache_capacity(capacity: usize) -> Self {
        Self::with_cache_and_concurrency(capacity, DEFAULT_MAX_CONCURRENCY)
    }

    pub fn with_max_concurrency(max_concurrency: usize) -> Self {
        Self::with_cache_and_concurrency(DEFAULT_CACHE_CAPACITY, max_concurrency)
    }

    pub fn with_cache_and_concurrency(capacity: usize, max_concurrency: usize) -> Self {
        Self {
            cache: Arc::new(CompiledModuleCache::new(capacity)),
            semaphore: Arc::new(Semaphore::new(
                max_concurrency.clamp(1, Semaphore::MAX_PERMITS),
            )),
        }
    }

    pub fn cache(&self) -> &CompiledModuleCache {
        &self.cache
    }

    pub fn cache_stats(&self) -> CacheStats {
        self.cache.stats()
    }

    /// Execute in a Tokio runtime with time enabled. The watchdog covers
    /// scheduling, compilation, guest execution and output validation.
    pub async fn execute(
        &self,
        wasm_bytes: &[u8],
        input: Value,
        limits: SandboxLimits,
    ) -> Result<SandboxExecutionResult, SandboxError> {
        limits.validate()?;
        if wasm_bytes.len() > limits.max_module_bytes {
            return Err(SandboxError::ModuleTooLarge);
        }
        if wasm_bytes.len() < 8 || !wasm_bytes.starts_with(b"\0asm") {
            return Err(SandboxError::CompilationFailed);
        }
        let input_bytes = serde_json::to_vec(&input).map_err(|_| SandboxError::InputTooLarge)?;
        if input_bytes.len() > limits.max_input_bytes {
            return Err(SandboxError::InputTooLarge);
        }

        let deadline = Instant::now() + Duration::from_millis(limits.timeout_ms);
        let permit = timeout_at(deadline.into(), self.semaphore.clone().acquire_owned())
            .await
            .map_err(|_| SandboxError::TimedOut)?
            .map_err(|_| SandboxError::Trap)?;
        let bytes = wasm_bytes.to_vec();
        let cache = self.cache.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut budget = Budget {
            deadline,
            cancelled: cancelled.clone(),
            max_fuel: limits.max_fuel,
            consumed: 0,
        };
        let mut job = tokio::task::spawn_blocking(move || {
            // A running blocking task can outlive the caller's timeout or cancellation.
            let _permit = permit;
            budget.check_time()?;
            let compiled = cache.module(&bytes);
            budget.check_time()?;
            let result = execute_module(&compiled?, &input_bytes, &limits, &mut budget);
            budget.check_time()?;
            result
        });
        match timeout_at(deadline.into(), &mut job).await {
            Ok(result) => result.map_err(|_| SandboxError::Trap)?,
            Err(_) => {
                cancelled.store(true, Ordering::Release);
                job.abort(); // Prevent a queued job from starting.
                Err(SandboxError::TimedOut)
            }
        }
    }
}

struct Budget {
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
    max_fuel: u64,
    consumed: u64,
}

impl Budget {
    fn check_time(&self) -> Result<(), SandboxError> {
        if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
            return Err(SandboxError::TimedOut);
        }
        Ok(())
    }

    fn grant(&self, store: &mut Store<Limiter>, required: u64) -> Result<u64, SandboxError> {
        let remaining = self.max_fuel.saturating_sub(self.consumed);
        if required > remaining {
            return Err(SandboxError::OutOfFuel);
        }
        let granted = remaining.min(FUEL_QUANTUM.max(required));
        store.set_fuel(granted).map_err(|_| SandboxError::Trap)?;
        Ok(granted)
    }

    fn call<P: WasmParams, R: WasmResults>(
        &mut self,
        store: &mut Store<Limiter>,
        func: TypedFunc<P, R>,
        params: P,
    ) -> Result<R, SandboxError> {
        self.check_time()?;
        let mut granted = self.grant(store, 1)?;
        let mut call = func.call_resumable(&mut *store, params);
        loop {
            self.check_time()?;
            let unused = store.get_fuel().map_err(|_| SandboxError::Trap)?;
            self.consumed += granted.saturating_sub(unused);
            match call.map_err(|error| store.data().error(error))? {
                TypedResumableCall::Finished(result) => return Ok(result),
                TypedResumableCall::HostTrap(_) => return Err(SandboxError::Trap),
                TypedResumableCall::OutOfFuel(handle) => {
                    granted = self.grant(store, handle.required_fuel().max(1))?;
                    call = handle.resume(&mut *store);
                }
            }
        }
    }
}

fn execute_module(
    module: &Module,
    input: &[u8],
    limits: &SandboxLimits,
    budget: &mut Budget,
) -> Result<SandboxExecutionResult, SandboxError> {
    let engine = module.engine();
    let mut store = Store::new(engine, Limiter::new(limits));
    store.limiter(|state| state);
    let instance = Linker::new(engine)
        .instantiate_and_start(&mut store, module)
        .map_err(|error| store.data().error(error))?;
    let memory = instance
        .get_memory(&store, ABI_MEMORY_EXPORT)
        .ok_or(SandboxError::MissingExport)?;
    let alloc = instance
        .get_typed_func::<i32, i32>(&store, ABI_ALLOC_EXPORT)
        .map_err(|_| SandboxError::MissingExport)?;
    let run = instance
        .get_typed_func::<(i32, i32), i64>(&store, ABI_RUN_EXPORT)
        .map_err(|_| SandboxError::MissingExport)?;

    let len = input.len() as i32; // bounded by HARD_MAX_INPUT_BYTES
    let ptr = budget.call(&mut store, alloc, len)?;
    let offset = usize::try_from(ptr).map_err(|_| store.data().trap())?;
    // Memory::write checks the entire range before copying any bytes.
    memory
        .write(&mut store, offset, input)
        .map_err(|_| store.data().trap())?;

    let packed = budget.call(&mut store, run, (ptr, len))? as u64;
    let start = (packed >> 32) as u32 as usize;
    let output_bytes = packed as u32 as usize;
    if output_bytes > limits.max_output_bytes {
        return Err(SandboxError::OutputTooLarge);
    }
    let end = start.checked_add(output_bytes).ok_or(SandboxError::Trap)?;
    let bytes = memory
        .data(&store)
        .get(start..end)
        .ok_or(SandboxError::Trap)?;
    Ok(SandboxExecutionResult {
        output: parse_output(bytes)?,
        fuel_consumed: budget.consumed,
        output_bytes,
    })
}
