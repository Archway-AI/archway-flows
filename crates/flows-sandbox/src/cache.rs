use crate::{
    ABI_ALLOC_EXPORT, ABI_MEMORY_EXPORT, ABI_RUN_EXPORT, SandboxError, TransformSpec,
    compile_transform_to_wasm,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};
use wasmi::{CompilationMode, Config, EnforcedLimits, Engine, ExternType, Module, ValType};

pub const DEFAULT_CACHE_CAPACITY: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheStats {
    pub len: usize,
    pub capacity: usize,
    pub hits: u64,
    pub misses: u64,
}

type ModuleDigest = [u8; 32];

// Keep source formats in separate key spaces. Only the digest and validated
// module survive a call, never the caller's base64 text or transform spec.
#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) enum ModuleKey {
    Wasm(ModuleDigest),
    Base64(ModuleDigest),
    Transform(ModuleDigest),
}

#[derive(Clone, Copy)]
pub(crate) enum Source<'a> {
    Wasm(&'a [u8]),
    Base64(&'a str),
    Transform(&'a TransformSpec),
}

impl Source<'_> {
    pub(crate) fn validate(self, max_bytes: usize) -> Result<(), SandboxError> {
        match self {
            Self::Wasm(bytes) if bytes.len() > max_bytes => Err(SandboxError::ModuleTooLarge),
            Self::Wasm(bytes) if bytes.len() < 8 || !bytes.starts_with(b"\0asm") => {
                Err(SandboxError::CompilationFailed)
            }
            Self::Base64(encoded) if encoded.len() > 4 * max_bytes.div_ceil(3) => {
                Err(SandboxError::ModuleTooLarge)
            }
            _ => Ok(()),
        }
    }

    fn key(self) -> Result<ModuleKey, SandboxError> {
        Ok(match self {
            Self::Wasm(bytes) => ModuleKey::Wasm(Sha256::digest(bytes).into()),
            Self::Base64(encoded) => ModuleKey::Base64(Sha256::digest(encoded).into()),
            Self::Transform(spec) => {
                let mut digest = Sha256::new();
                serde_json::to_writer(&mut digest, spec)
                    .map_err(|_| SandboxError::InvalidOutputJson)?;
                ModuleKey::Transform(digest.finalize().into())
            }
        })
    }
}

pub(crate) enum PreparedModule {
    Cached { module: Module, module_bytes: usize },
    Compile(ModuleKey, Vec<u8>),
}

struct Entry {
    module_bytes: usize,
    module: Module,
    last_used: u128,
}

#[derive(Default)]
struct State {
    entries: BTreeMap<ModuleKey, Entry>,
    clock: u128,
    hits: u64,
    misses: u64,
}

/// LRU of validated guest code. A capacity of zero disables retention.
/// Lookups update recency, but inspecting the cache does not.
pub struct CompiledModuleCache {
    capacity: usize,
    state: Mutex<State>,
}

impl CompiledModuleCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            state: Mutex::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    pub fn len(&self) -> usize {
        self.lock().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn hits(&self) -> u64 {
        self.lock().hits
    }

    pub fn misses(&self) -> u64 {
        self.lock().misses
    }

    pub fn stats(&self) -> CacheStats {
        let state = self.lock();
        CacheStats {
            len: state.entries.len(),
            capacity: self.capacity,
            hits: state.hits,
            misses: state.misses,
        }
    }

    /// Drop all retained modules and reset the counters.
    pub fn clear(&self) {
        *self.lock() = State::default();
    }

    pub fn contains_digest(&self, digest: &ModuleDigest) -> bool {
        self.lock().entries.contains_key(&ModuleKey::Wasm(*digest))
    }

    pub(crate) fn prepare(
        &self,
        source: Source<'_>,
        max_bytes: usize,
    ) -> Result<PreparedModule, SandboxError> {
        let key = source.key()?;
        {
            let mut state = self.lock();
            state.clock += 1;
            let now = state.clock;
            if let Some(entry) = state.entries.get_mut(&key) {
                if entry.module_bytes > max_bytes {
                    return Err(SandboxError::ModuleTooLarge);
                }
                entry.last_used = now;
                let ready = PreparedModule::Cached {
                    module: entry.module.clone(),
                    module_bytes: entry.module_bytes,
                };
                state.hits += 1;
                return Ok(ready);
            }
            state.misses += 1;
        }

        let bytes = match source {
            Source::Wasm(bytes) => bytes.to_vec(),
            Source::Base64(encoded) => STANDARD
                .decode(encoded)
                .map_err(|_| SandboxError::CompilationFailed)?,
            Source::Transform(spec) => compile_transform_to_wasm(spec)?,
        };
        Source::Wasm(&bytes).validate(max_bytes)?;
        Ok(PreparedModule::Compile(key, bytes))
    }

    pub(crate) fn module(&self, prepared: PreparedModule) -> Result<Module, SandboxError> {
        let (key, bytes) = match prepared {
            PreparedModule::Cached { module, .. } => return Ok(module),
            PreparedModule::Compile(key, bytes) => (key, bytes),
        };
        // Compilation never holds the mutex. Concurrent misses can compile
        // independently, but must not evict a second entry for the same key.
        let module = compile(&bytes)?;
        if self.capacity != 0 {
            let mut state = self.lock();
            state.clock += 1;
            let last_used = state.clock;
            if state.entries.len() == self.capacity && !state.entries.contains_key(&key) {
                let oldest = state
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_used)
                    .map(|(key, _)| *key)
                    .expect("nonzero capacity and full cache");
                state.entries.remove(&oldest);
            }
            state.entries.insert(
                key,
                Entry {
                    module_bytes: bytes.len(),
                    module: module.clone(),
                    last_used,
                },
            );
        }
        Ok(module)
    }
}

fn compile(bytes: &[u8]) -> Result<Module, SandboxError> {
    // SIMD, relaxed SIMD and memory64 are compiled out of this wasmi build.
    // Strict limits bound declarations and signatures. The enabled validator
    // also bounds locals, and single-memory/MVP tables narrow the counts to one.
    let mut config = Config::default();
    config
        .consume_fuel(true)
        .allow_start_fn(false)
        .ignore_custom_sections(true)
        .compilation_mode(CompilationMode::Eager)
        .wasm_multi_memory(false)
        .wasm_tail_call(false)
        .wasm_custom_page_sizes(false)
        .wasm_wide_arithmetic(false)
        .wasm_reference_types(false)
        .wasm_extended_const(false)
        .wasm_mutable_global(true)
        .wasm_sign_extension(true)
        .wasm_saturating_float_to_int(true)
        .wasm_bulk_memory(true)
        .wasm_multi_value(true)
        .set_max_recursion_depth(128)
        .set_max_stack_height(256 * 1024)
        .enforced_limits(EnforcedLimits::strict());

    // Wasmi stores compiled functions in the engine. Give it the lifetime
    // of this module so eviction also releases the generated code.
    let engine = Engine::new(&config);
    let module = Module::new(&engine, bytes).map_err(|err| match err.kind() {
        // table.grow (and its reference operand) cannot execute with reference
        // types disabled. Report the same trap as a denied table allocation.
        // The validator exposes no distinct code for disabled instructions.
        wasmi::errors::ErrorKind::Wasm(problem)
            if problem.message() == "reference types support is not enabled"
                && matches!(
                    bytes.get(problem.offset()..),
                    Some([0xd0 | 0xd2, ..] | [0xfc, 0x0f, ..])
                ) =>
        {
            SandboxError::Trap
        }
        _ => SandboxError::CompilationFailed,
    })?;
    if module.imports().next().is_some() {
        return Err(SandboxError::DisallowedImport);
    }

    use ValType::{I32, I64};
    let signature = |name, params: &[ValType], result| {
        matches!(module.get_export(name), Some(ExternType::Func(ty))
            if ty.params() == params && ty.results() == [result])
    };
    if !matches!(
        module.get_export(ABI_MEMORY_EXPORT),
        Some(ExternType::Memory(_))
    ) || !signature(ABI_ALLOC_EXPORT, &[I32], I32)
        || !signature(ABI_RUN_EXPORT, &[I32, I32], I64)
    {
        return Err(SandboxError::MissingExport);
    }
    Ok(module)
}
