use crate::{
    ABI_ALLOC_EXPORT, ABI_MEMORY_EXPORT, ABI_RUN_EXPORT, CacheStats, CompiledModuleCache,
    DEFAULT_CACHE_CAPACITY, SandboxError, SandboxLimits, TransformSpec, cache::Source,
    limiter::Limiter, validation::parse_output,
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
// Wasmi 2.0.6 has no engine epoch interrupts. Keep the interpreter
// interruptible on long runs, with finer checks near the deadline.
const MAX_FUEL_PER_CHECK: u64 = 256 * 1024;
const INLINE_TRANSFORM_BYTES: usize = 1024;
const INLINE_TRANSFORM_FUEL: u64 = 64_000;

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
        self.execute_source(Source::Wasm(wasm_bytes), input, limits)
            .await
    }

    pub async fn execute_transform(
        &self,
        spec: &TransformSpec,
        input: Value,
        limits: SandboxLimits,
    ) -> Result<SandboxExecutionResult, SandboxError> {
        self.execute_source(Source::Transform(spec), input, limits)
            .await
    }

    pub async fn execute_base64(
        &self,
        wasm_base64: &str,
        input: Value,
        limits: SandboxLimits,
    ) -> Result<SandboxExecutionResult, SandboxError> {
        self.execute_source(Source::Base64(wasm_base64), input, limits)
            .await
    }

    async fn execute_source(
        &self,
        source: Source<'_>,
        input: Value,
        limits: SandboxLimits,
    ) -> Result<SandboxExecutionResult, SandboxError> {
        limits.validate()?;
        source.validate(limits.max_module_bytes)?;
        let deadline = Instant::now() + Duration::from_millis(limits.timeout_ms);
        let input_bytes = serde_json::to_vec(&input).map_err(|_| SandboxError::InputTooLarge)?;
        if input_bytes.len() > limits.max_input_bytes {
            return Err(SandboxError::InputTooLarge);
        }

        let permit = timeout_at(deadline.into(), self.semaphore.clone().acquire_owned())
            .await
            .map_err(|_| SandboxError::TimedOut)?
            .map_err(|_| SandboxError::Trap)?;
        let inline_candidate = matches!(source, Source::Transform(_))
            && limits.max_fuel <= INLINE_TRANSFORM_FUEL
            && input_bytes.len() <= INLINE_TRANSFORM_BYTES;
        let key = source.key()?;
        if let Some((module, module_bytes)) =
            self.cache.lookup_key(&key, limits.max_module_bytes)?
        {
            if inline_candidate && module_bytes <= INLINE_TRANSFORM_BYTES {
                let _permit = permit;
                let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
                let mut budget = Budget {
                    deadline,
                    cancelled: cancel.0.clone(),
                    reserve: 0,
                };
                budget.check_time()?;
                let result = execute_module(&module, &input_bytes, &limits, &mut budget);
                budget.check_time()?;
                return result;
            }
            let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
            let mut budget = Budget {
                deadline,
                cancelled: cancel.0.clone(),
                reserve: limits.max_fuel,
            };
            let mut job = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                budget.check_time()?;
                let result = execute_module(&module, &input_bytes, &limits, &mut budget);
                budget.check_time()?;
                result
            });
            return match timeout_at(deadline.into(), &mut job).await {
                Ok(result) => result.map_err(|_| SandboxError::Trap)?,
                Err(_) => {
                    job.abort();
                    Err(SandboxError::TimedOut)
                }
            };
        }
        let owned_source = source.to_owned();
        let cache = self.cache.clone();
        let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        let mut budget = Budget {
            deadline,
            cancelled: cancel.0.clone(),
            reserve: limits.max_fuel,
        };
        let mut job = tokio::task::spawn_blocking(move || {
            // A running blocking task can outlive the caller's timeout or cancellation.
            let _permit = permit;
            budget.check_time()?;
            let prepared = cache.prepare_owned(key, owned_source, limits.max_module_bytes);
            budget.check_time()?;
            let prepared = prepared?;
            let compiled = cache.module(prepared);
            budget.check_time()?;
            let compiled = compiled?;
            let result = execute_module(&compiled, &input_bytes, &limits, &mut budget);
            budget.check_time()?;
            result
        });
        match timeout_at(deadline.into(), &mut job).await {
            Ok(result) => result.map_err(|_| SandboxError::Trap)?,
            Err(_) => {
                job.abort();
                Err(SandboxError::TimedOut)
            }
        }
    }
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

struct Budget {
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
    reserve: u64,
}

impl Budget {
    fn check_time(&self) -> Result<(), SandboxError> {
        if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
            return Err(SandboxError::TimedOut);
        }
        Ok(())
    }

    fn refill(&mut self, store: &mut Store<Limiter>, required: u64) -> Result<(), SandboxError> {
        self.check_time()?;
        let unused = store.get_fuel().map_err(|_| SandboxError::Trap)?;
        let remaining = self.reserve + unused;
        if required > remaining || self.reserve == 0 {
            return Err(SandboxError::OutOfFuel);
        }
        let millis = self
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        let slice = (millis.max(1) * 4096).min(MAX_FUEL_PER_CHECK);
        let granted = remaining.min(slice.max(required));
        self.reserve = remaining - granted;
        store.set_fuel(granted).map_err(|_| SandboxError::Trap)
    }

    fn call<P: WasmParams, R: WasmResults>(
        &mut self,
        store: &mut Store<Limiter>,
        func: TypedFunc<P, R>,
        params: P,
    ) -> Result<R, SandboxError> {
        self.check_time()?;
        if self.reserve == 0 {
            return func
                .call(&mut *store, params)
                .map_err(|error| store.data().error(error));
        }
        let mut call = func.call_resumable(&mut *store, params);
        loop {
            match call.map_err(|error| store.data().error(error))? {
                TypedResumableCall::Finished(result) => return Ok(result),
                TypedResumableCall::HostTrap(_) => return Err(SandboxError::Trap),
                TypedResumableCall::OutOfFuel(handle) => {
                    self.refill(store, handle.required_fuel())?;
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

    let len = i32::try_from(input.len()).map_err(|_| SandboxError::InputTooLarge)?;
    if budget.reserve == 0 {
        store
            .set_fuel(limits.max_fuel)
            .map_err(|_| SandboxError::Trap)?;
    } else {
        budget.refill(&mut store, 1)?;
    }
    let ptr = budget.call(&mut store, alloc, len)?;
    let offset = usize::try_from(ptr).map_err(|_| store.data().trap())?;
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
        fuel_consumed: limits.max_fuel
            - budget.reserve
            - store.get_fuel().map_err(|_| SandboxError::Trap)?,
        output_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_transform_preparation_runs_off_async_executor() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let sandbox = WasmSandbox::with_cache_capacity(8);
            let spec = TransformSpec::Wrap {
                key: "wrapped".into(),
            };
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = started_tx.send(());
                let _ = release_rx.blocking_recv();
            });
            started_rx.await.unwrap();

            let cold = sandbox.execute_transform(
                &spec,
                serde_json::json!({"a": 1}),
                SandboxLimits {
                    timeout_ms: 500,
                    ..Default::default()
                },
            );
            tokio::pin!(cold);

            let mut ticks = 0usize;
            for _ in 0..3 {
                tokio::select! {
                    biased;
                    res = &mut cold => panic!("cold transform unexpectedly completed inline: {res:?}"),
                    _ = tokio::task::yield_now() => {
                        ticks += 1;
                    }
                }
            }
            assert_eq!(ticks, 3);
            // Preparation itself has not started on the async executor while the blocking pool is occupied.
            assert_eq!(sandbox.cache_stats().misses, 0);
            release_tx.send(()).unwrap();
            blocker.await.unwrap();

            let res = cold.await.unwrap();
            assert_eq!(res.output, serde_json::json!({"wrapped": {"a": 1}}));
            assert_eq!(sandbox.cache_stats().misses, 1);
            assert_eq!(sandbox.cache_stats().hits, 0);

            let warm = sandbox
                .execute_transform(&spec, serde_json::json!({"a": 2}), SandboxLimits::default())
                .await
                .unwrap();
            assert_eq!(warm.output, serde_json::json!({"wrapped": {"a": 2}}));
            assert_eq!(sandbox.cache_stats().hits, 1);
        });
    }
}
