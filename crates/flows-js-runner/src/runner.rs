use crate::compiler::compile_js_source;
use flows_sandbox::{
    HARD_MAX_INPUT_BYTES, HARD_MAX_MODULE_BYTES, SandboxError, SandboxLimits,
    js_protocol::{
        MAX_HEADER_BYTES, PHASE_EXECUTION_STARTED, PHASE_READY, PHASE_RESPONSE, PROTOCOL_MAGIC,
        RunnerMode, RunnerRequestHeader, RunnerResponseMeta, max_compiled_bytes,
        remaining_deadline, serialize_bounded, validate_js_sizes, validate_output,
    },
};
use rquickjs::{
    Context, Ctx, Error as JsError, Function, Module, Object, Runtime, Value as JsValue,
    context::intrinsic,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
    object::Filter,
};
use serde_json::{Map, Number, Value};
use std::io::{self, BufReader, Read, Write};
use std::process::ExitCode;
use std::sync::{
    Arc,
    atomic::{AtomicU8, AtomicU64, Ordering},
};
use std::time::Instant;

const JS_STACK_LIMIT_BYTES: usize = 256 * 1024;
const FUEL_PER_INTERRUPT_TICK: u64 = 1_000;
const INTERRUPT_NONE: u8 = 0;
const INTERRUPT_TIMED_OUT: u8 = 1;
const INTERRUPT_OUT_OF_FUEL: u8 = 2;
const MAX_OUTPUT_DEPTH: usize = 64;
const MAX_OUTPUT_VALUES: usize = 100_000;

struct DenyResolver;

impl Resolver for DenyResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        _base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        Err(JsError::new_resolving(_base, name))
    }
}

struct DenyLoader;

impl Loader for DenyLoader {
    fn load<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, Declared>> {
        Err(JsError::new_loading(name))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExecPhase {
    ParseInput,
    CompileModule,
    EvaluateModule,
    CallEntry,
    ExtractOutput,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InternalExecErr {
    Error(SandboxError),
    NullException,
}

impl From<SandboxError> for InternalExecErr {
    fn from(err: SandboxError) -> Self {
        Self::Error(err)
    }
}

fn check_deadline(deadline: Instant, reason: &AtomicU8) -> Result<(), SandboxError> {
    if Instant::now() >= deadline || reason.load(Ordering::Acquire) == INTERRUPT_TIMED_OUT {
        return Err(SandboxError::TimedOut);
    }
    if reason.load(Ordering::Acquire) == INTERRUPT_OUT_OF_FUEL {
        return Err(SandboxError::OutOfFuel);
    }
    Ok(())
}

fn is_engine_oom<'js>(caught: &JsValue<'js>, internal_error_proto: Option<&Object<'js>>) -> bool {
    if let (Some(obj), Some(proto)) = (caught.as_object(), internal_error_proto)
        && obj
            .get_prototype()
            .as_ref()
            .is_some_and(|p| p.as_value() == proto.as_value())
        && matches!(
            obj.get::<_, String>("message").ok().as_deref(),
            Some("out of memory" | "out of memory in regexp execution" | "string too long")
        )
    {
        return true;
    }
    false
}

fn map_js_error<'js>(
    ctx: &Ctx<'js>,
    err: JsError,
    phase: ExecPhase,
    internal_error_proto: Option<&Object<'js>>,
    deadline: Instant,
    reason: &AtomicU8,
) -> InternalExecErr {
    if let Err(budget_err) = check_deadline(deadline, reason) {
        return InternalExecErr::Error(budget_err);
    }
    match err {
        JsError::Allocation => InternalExecErr::Error(SandboxError::MemoryLimitExceeded),
        JsError::Resolving { .. } | JsError::Loading { .. } => {
            InternalExecErr::Error(SandboxError::DisallowedImport)
        }
        JsError::Exception => {
            let caught = ctx.catch();
            if caught.is_null() {
                return InternalExecErr::NullException;
            }
            if is_engine_oom(&caught, internal_error_proto) {
                return InternalExecErr::Error(SandboxError::MemoryLimitExceeded);
            }
            InternalExecErr::Error(match phase {
                ExecPhase::CompileModule => SandboxError::CompilationFailed,
                ExecPhase::ParseInput | ExecPhase::EvaluateModule | ExecPhase::CallEntry => {
                    SandboxError::Trap
                }
                ExecPhase::ExtractOutput => SandboxError::InvalidOutputJson,
            })
        }
        _ => InternalExecErr::Error(match phase {
            ExecPhase::CompileModule => SandboxError::CompilationFailed,
            ExecPhase::ExtractOutput => SandboxError::InvalidOutputJson,
            _ => SandboxError::Trap,
        }),
    }
}

struct ExtractState<'a, 'js> {
    ctx: &'a Ctx<'js>,
    object_proto: Object<'js>,
    array_proto: Object<'js>,
    get_own_prop_desc: Function<'js>,
    internal_error_proto: Option<Object<'js>>,
    limits: &'a SandboxLimits,
    deadline: Instant,
    reason: &'a AtomicU8,
    ancestors: Vec<Object<'js>>,
    nodes_visited: usize,
    min_bytes: usize,
}

impl<'a, 'js> ExtractState<'a, 'js> {
    /// Accounts a strict lower bound on serialized UTF-8 JSON bytes without
    /// counting object keys as extra JSON values.
    fn bump_bytes(&mut self, min_serialized_bytes: usize) -> Result<(), InternalExecErr> {
        check_deadline(self.deadline, self.reason)?;
        self.min_bytes = self.min_bytes.saturating_add(min_serialized_bytes);
        if self.min_bytes > self.limits.max_output_bytes {
            return Err(SandboxError::OutputTooLarge.into());
        }
        Ok(())
    }

    fn bump_node(&mut self, min_serialized_bytes: usize) -> Result<(), InternalExecErr> {
        self.bump_bytes(min_serialized_bytes)?;
        self.nodes_visited += 1;
        if self.nodes_visited > MAX_OUTPUT_VALUES {
            return Err(SandboxError::OutputTooLarge.into());
        }
        Ok(())
    }

    fn read_enumerable_data_property(
        &self,
        obj: &Object<'js>,
        key: &str,
    ) -> Result<JsValue<'js>, InternalExecErr> {
        let desc_val: JsValue<'js> =
            self.get_own_prop_desc
                .call((obj.clone(), key))
                .map_err(|err| {
                    map_js_error(
                        self.ctx,
                        err,
                        ExecPhase::ExtractOutput,
                        self.internal_error_proto.as_ref(),
                        self.deadline,
                        self.reason,
                    )
                })?;
        let Some(desc) = desc_val.as_object() else {
            return Err(SandboxError::InvalidOutputJson.into());
        };
        if desc.get::<_, bool>("enumerable").ok() != Some(true) {
            return Err(SandboxError::InvalidOutputJson.into());
        }
        // Reject getter/setter accessors without invoking them.
        if desc.contains_key("get").unwrap_or(true)
            || desc.contains_key("set").unwrap_or(true)
            || !desc.contains_key("value").unwrap_or(false)
        {
            return Err(SandboxError::InvalidOutputJson.into());
        }
        desc.get::<_, JsValue<'js>>("value").map_err(|err| {
            map_js_error(
                self.ctx,
                err,
                ExecPhase::ExtractOutput,
                self.internal_error_proto.as_ref(),
                self.deadline,
                self.reason,
            )
        })
    }

    fn convert(&mut self, value: JsValue<'js>, depth: usize) -> Result<Value, InternalExecErr> {
        check_deadline(self.deadline, self.reason)?;
        if depth > MAX_OUTPUT_DEPTH {
            return Err(SandboxError::InvalidOutputJson.into());
        }
        if value.is_null() {
            self.bump_node(4)?;
            return Ok(Value::Null);
        }
        if let Some(b) = value.as_bool() {
            self.bump_node(if b { 4 } else { 5 })?;
            return Ok(Value::Bool(b));
        }
        if let Some(n) = value.as_int() {
            self.bump_node(1)?;
            return Ok(Value::Number(Number::from(n)));
        }
        if let Some(f) = value.as_float() {
            if !f.is_finite() || (f == 0.0 && f.is_sign_negative()) {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            const MAX_SAFE_INT_F64: f64 = 9_007_199_254_740_991.0;
            let num = if f.fract() == 0.0 && (-MAX_SAFE_INT_F64..=MAX_SAFE_INT_F64).contains(&f) {
                Number::from(f as i64)
            } else {
                Number::from_f64(f).ok_or(SandboxError::InvalidOutputJson)?
            };
            self.bump_node(1)?;
            return Ok(Value::Number(num));
        }
        if let Some(s) = value.as_string() {
            let text = s.to_string().map_err(|_| SandboxError::InvalidOutputJson)?;
            self.bump_node(text.len().saturating_add(2))?;
            return Ok(Value::String(text));
        }
        if value.is_undefined()
            || value.is_function()
            || value.is_symbol()
            || value.is_big_int()
            || value.is_promise()
            || value.is_constructor()
            || value.is_exception()
        {
            return Err(SandboxError::InvalidOutputJson.into());
        }

        if let Some(arr) = value.as_array() {
            let obj = arr.as_object().clone();
            if self
                .ancestors
                .iter()
                .any(|a| a.as_value() == obj.as_value())
            {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            if obj
                .get_prototype()
                .as_ref()
                .is_none_or(|p| p.as_value() != self.array_proto.as_value())
            {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            // Reject any own symbol keys (enumerable or non-enumerable).
            if obj
                .own_keys::<JsValue<'js>>(Filter::new().symbol())
                .next()
                .is_some()
            {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            let len = arr.len();
            if len > self.limits.max_output_bytes {
                return Err(SandboxError::OutputTooLarge.into());
            }
            // Enumerate ALL own string keys (including non-enumerable) to guarantee
            // dense indices, no expando properties, and no hidden properties.
            let mut own_index_count = 0usize;
            for key_res in obj.own_keys::<String>(Filter::new().string()) {
                check_deadline(self.deadline, self.reason)?;
                let key = key_res.map_err(|err| {
                    map_js_error(
                        self.ctx,
                        err,
                        ExecPhase::ExtractOutput,
                        self.internal_error_proto.as_ref(),
                        self.deadline,
                        self.reason,
                    )
                })?;
                if key == "length" {
                    continue;
                }
                match key.parse::<usize>().ok() {
                    Some(idx) if idx < len && idx.to_string() == key => {
                        own_index_count += 1;
                    }
                    _ => return Err(SandboxError::InvalidOutputJson.into()),
                }
            }
            if own_index_count != len {
                return Err(SandboxError::InvalidOutputJson.into());
            }

            self.bump_node(2usize.saturating_add(len.saturating_sub(1)))?;
            self.ancestors.push(obj.clone());
            let mut out = Vec::with_capacity(len.min(1024));
            let res = (|| {
                for i in 0..len {
                    let key = i.to_string();
                    let elem = self.read_enumerable_data_property(&obj, &key)?;
                    out.push(self.convert(elem, depth + 1)?);
                }
                Ok(Value::Array(out))
            })();
            self.ancestors.pop();
            return res;
        }

        if let Some(obj) = value.as_object() {
            let obj = obj.clone();
            if self
                .ancestors
                .iter()
                .any(|a| a.as_value() == obj.as_value())
            {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            match obj.get_prototype() {
                None => {}
                Some(proto) if proto.as_value() == self.object_proto.as_value() => {}
                Some(_) => return Err(SandboxError::InvalidOutputJson.into()),
            }
            // Reject any own symbol keys (enumerable or non-enumerable).
            if obj
                .own_keys::<JsValue<'js>>(Filter::new().symbol())
                .next()
                .is_some()
            {
                return Err(SandboxError::InvalidOutputJson.into());
            }
            self.bump_node(2)?;
            self.ancestors.push(obj.clone());
            let mut map = Map::new();
            let res = (|| {
                let mut first = true;
                for key_res in obj.own_keys::<String>(Filter::new().string()) {
                    check_deadline(self.deadline, self.reason)?;
                    let key = key_res.map_err(|err| {
                        map_js_error(
                            self.ctx,
                            err,
                            ExecPhase::ExtractOutput,
                            self.internal_error_proto.as_ref(),
                            self.deadline,
                            self.reason,
                        )
                    })?;
                    if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                        return Err(SandboxError::UnsafeOutputKey.into());
                    }
                    let child = self.read_enumerable_data_property(&obj, &key)?;
                    let overhead = key.len().saturating_add(if first { 3 } else { 4 });
                    first = false;
                    self.bump_bytes(overhead)?;
                    let converted = self.convert(child, depth + 1)?;
                    map.insert(key, converted);
                }
                Ok(Value::Object(map))
            })();
            self.ancestors.pop();
            return res;
        }

        Err(SandboxError::InvalidOutputJson.into())
    }
}

struct PrewarmedJsEngine {
    runtime: Runtime,
    context: Context,
}

impl PrewarmedJsEngine {
    fn new() -> Result<Self, SandboxError> {
        let runtime = Runtime::new().map_err(|_| SandboxError::MemoryLimitExceeded)?;
        runtime.set_max_stack_size(JS_STACK_LIMIT_BYTES);
        runtime.set_loader(DenyResolver, DenyLoader);
        let context = Context::builder()
            .with::<(
                intrinsic::Date,
                intrinsic::Eval,
                intrinsic::RegExpCompiler,
                intrinsic::RegExp,
                intrinsic::Json,
                intrinsic::Proxy,
                intrinsic::MapSet,
                intrinsic::TypedArrays,
                intrinsic::Promise,
                intrinsic::WeakRef,
                intrinsic::DOMException,
            )>()
            .build(&runtime)
            .map_err(|_| SandboxError::MemoryLimitExceeded)?;
        Ok(Self { runtime, context })
    }
}

fn execute_compiled(
    engine: &PrewarmedJsEngine,
    compiled_module: &str,
    input_json: &str,
    limits: &SandboxLimits,
    deadline: Instant,
) -> Result<(Vec<u8>, usize, u64), SandboxError> {
    let reason = Arc::new(AtomicU8::new(INTERRUPT_NONE));
    check_deadline(deadline, &reason)?;

    let PrewarmedJsEngine { runtime, context } = engine;
    let baseline_bytes = usize::try_from(runtime.memory_usage().malloc_size).unwrap_or(usize::MAX);
    if baseline_bytes > limits.max_memory_bytes {
        return Err(SandboxError::MemoryLimitExceeded);
    }
    runtime.set_memory_limit(limits.max_memory_bytes);

    let ticks = Arc::new(AtomicU64::new(0));
    let max_ticks = (limits.max_fuel / FUEL_PER_INTERRUPT_TICK).max(1);
    let ticks_cb = Arc::clone(&ticks);
    let reason_cb = Arc::clone(&reason);
    runtime.set_interrupt_handler(Some(Box::new(move || {
        if Instant::now() >= deadline {
            reason_cb.store(INTERRUPT_TIMED_OUT, Ordering::Release);
            return true;
        }
        if ticks_cb.fetch_add(1, Ordering::Relaxed) >= max_ticks {
            reason_cb.store(INTERRUPT_OUT_OF_FUEL, Ordering::Release);
            return true;
        }
        false
    })));

    let value_result = context.with(|ctx| -> Result<Value, InternalExecErr> {
        check_deadline(deadline, &reason)?;
        let globals = ctx.globals();

        let object_ctor: Object<'_> = globals.get("Object").map_err(|_| SandboxError::Trap)?;
        let object_proto: Object<'_> = object_ctor
            .get("prototype")
            .map_err(|_| SandboxError::Trap)?;
        let get_own_prop_desc: Function<'_> = object_ctor
            .get("getOwnPropertyDescriptor")
            .map_err(|_| SandboxError::Trap)?;
        let array_ctor: Object<'_> = globals.get("Array").map_err(|_| SandboxError::Trap)?;
        let array_proto: Object<'_> = array_ctor
            .get("prototype")
            .map_err(|_| SandboxError::Trap)?;
        let internal_error_proto: Option<Object<'_>> = globals
            .get::<_, Object<'_>>("InternalError")
            .ok()
            .and_then(|ctor| ctor.get::<_, Object<'_>>("prototype").ok());

        globals.remove("eval").map_err(|_| SandboxError::Trap)?;
        let _ = globals.remove("InternalError");

        let input_val = ctx.json_parse(input_json).map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::ParseInput,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;

        let declared =
            Module::declare(ctx.clone(), "flow_code.mjs", compiled_module).map_err(|err| {
                map_js_error(
                    &ctx,
                    err,
                    ExecPhase::CompileModule,
                    internal_error_proto.as_ref(),
                    deadline,
                    &reason,
                )
            })?;
        let (evaluated, eval_promise) = declared.eval().map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::EvaluateModule,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;
        eval_promise.finish::<()>().map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::EvaluateModule,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;

        let namespace = evaluated.namespace().map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::EvaluateModule,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;
        let entry: JsValue<'_> = namespace.get("default").map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::EvaluateModule,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;
        let entry_fn = Function::from_value(entry).map_err(|_| SandboxError::MissingExport)?;

        let result: JsValue<'_> = entry_fn.call((input_val,)).map_err(|err| {
            map_js_error(
                &ctx,
                err,
                ExecPhase::CallEntry,
                internal_error_proto.as_ref(),
                deadline,
                &reason,
            )
        })?;
        check_deadline(deadline, &reason)?;

        let mut extractor = ExtractState {
            ctx: &ctx,
            object_proto,
            array_proto,
            get_own_prop_desc,
            internal_error_proto,
            limits,
            deadline,
            reason: &reason,
            ancestors: Vec::new(),
            nodes_visited: 0,
            min_bytes: 0,
        };
        let converted = extractor.convert(result, 0)?;
        check_deadline(deadline, &reason)?;
        Ok(converted)
    });

    check_deadline(deadline, &reason)?;
    let value = match value_result {
        Ok(value) => value,
        Err(InternalExecErr::Error(err)) => return Err(err),
        Err(InternalExecErr::NullException) => {
            let usage = runtime.memory_usage();
            if usage.malloc_size as usize >= limits.max_memory_bytes.saturating_sub(64 * 1024) {
                return Err(SandboxError::MemoryLimitExceeded);
            }
            return Err(SandboxError::Trap);
        }
    };
    validate_output(&value)?;
    let bytes = serialize_bounded(
        &value,
        limits.max_output_bytes,
        SandboxError::OutputTooLarge,
    )?;
    check_deadline(deadline, &reason)?;
    let output_bytes = bytes.len();
    let fuel_consumed = ticks
        .load(Ordering::Relaxed)
        .saturating_mul(FUEL_PER_INTERRUPT_TICK)
        .clamp(1, limits.max_fuel);
    Ok((bytes, output_bytes, fuel_consumed))
}

fn write_err(stdout: &mut impl Write, error: SandboxError) -> io::Result<()> {
    let meta = serde_json::to_vec(&RunnerResponseMeta::Err { error }).map_err(io::Error::other)?;
    let mut frame = Vec::with_capacity(5 + meta.len());
    frame.push(PHASE_RESPONSE);
    frame.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    frame.extend_from_slice(&meta);
    stdout.write_all(&frame)?;
    stdout.flush()
}

fn write_ok(
    stdout: &mut impl Write,
    output_json: &[u8],
    output_bytes: usize,
    fuel_consumed: u64,
    compiled_module: Option<&[u8]>,
) -> io::Result<()> {
    let compiled = compiled_module.unwrap_or(&[]);
    let meta = serde_json::to_vec(&RunnerResponseMeta::Ok {
        output_bytes,
        fuel_consumed,
        output_json_len: output_json.len(),
        compiled_len: compiled.len(),
    })
    .map_err(io::Error::other)?;
    let mut frame = Vec::with_capacity(5 + meta.len() + output_json.len() + compiled.len());
    frame.push(PHASE_RESPONSE);
    frame.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    frame.extend_from_slice(&meta);
    frame.extend_from_slice(output_json);
    if !compiled.is_empty() {
        frame.extend_from_slice(compiled);
    }
    stdout.write_all(&frame)?;
    stdout.flush()
}

pub fn run_js_runner_stdio() -> ExitCode {
    let emit_ready = std::env::args().skip(1).any(|arg| arg == "--ready-signal");
    let mut prewarmed = PrewarmedJsEngine::new().ok();
    let mut stdin = BufReader::new(io::stdin().lock());
    let mut stdout = io::stdout().lock();

    if emit_ready && (stdout.write_all(&[PHASE_READY]).is_err() || stdout.flush().is_err()) {
        return ExitCode::FAILURE;
    }

    let mut magic = [0u8; 5];
    if stdin.read_exact(&mut magic).is_err() || &magic != PROTOCOL_MAGIC {
        return ExitCode::FAILURE;
    }
    let mut header_len_buf = [0u8; 4];
    if stdin.read_exact(&mut header_len_buf).is_err() {
        return ExitCode::FAILURE;
    }
    let header_len = u32::from_be_bytes(header_len_buf) as usize;
    if header_len == 0 || header_len > MAX_HEADER_BYTES {
        return ExitCode::FAILURE;
    }
    let mut header_buf = vec![0u8; header_len];
    if stdin.read_exact(&mut header_buf).is_err() {
        return ExitCode::FAILURE;
    }
    let Ok(header) = serde_json::from_slice::<RunnerRequestHeader>(&header_buf) else {
        return ExitCode::FAILURE;
    };
    if header.limits.validate().is_err() {
        let _ = write_err(&mut stdout, SandboxError::InvalidLimits);
        return ExitCode::SUCCESS;
    }
    let max_code = match header.mode {
        RunnerMode::CompileAndRun => header.limits.max_module_bytes.min(HARD_MAX_MODULE_BYTES),
        RunnerMode::RunCompiled => max_compiled_bytes(header.limits.max_module_bytes),
    };
    if header.code_len > max_code {
        let _ = write_err(&mut stdout, SandboxError::ModuleTooLarge);
        return ExitCode::SUCCESS;
    }
    if header.input_len > header.limits.max_input_bytes.min(HARD_MAX_INPUT_BYTES) {
        let _ = write_err(&mut stdout, SandboxError::InputTooLarge);
        return ExitCode::SUCCESS;
    }

    let mut code_buf = vec![0u8; header.code_len];
    if stdin.read_exact(&mut code_buf).is_err() {
        return ExitCode::FAILURE;
    }
    let mut input_buf = vec![0u8; header.input_len];
    if stdin.read_exact(&mut input_buf).is_err() {
        return ExitCode::FAILURE;
    }

    let deadline = remaining_deadline(header.remaining_ms);
    let Ok(code_str) = String::from_utf8(code_buf) else {
        let _ = write_err(&mut stdout, SandboxError::CompilationFailed);
        return ExitCode::SUCCESS;
    };
    let Ok(input_str) = String::from_utf8(input_buf) else {
        let _ = write_err(&mut stdout, SandboxError::InputTooLarge);
        return ExitCode::SUCCESS;
    };

    let (compiled_module, return_compiled) = match header.mode {
        RunnerMode::CompileAndRun => match compile_js_source(header.language, &code_str) {
            Ok(compiled) => {
                if let Err(error) = validate_js_sizes(
                    code_str.len(),
                    compiled.len(),
                    header.limits.max_module_bytes,
                ) {
                    let _ = write_err(&mut stdout, error);
                    return ExitCode::SUCCESS;
                }
                if Instant::now() >= deadline {
                    let _ = write_err(&mut stdout, SandboxError::TimedOut);
                    return ExitCode::SUCCESS;
                }
                let clone_for_cache = compiled.clone();
                (compiled, Some(clone_for_cache))
            }
            Err(error) => {
                let _ = write_err(&mut stdout, error);
                return ExitCode::SUCCESS;
            }
        },
        RunnerMode::RunCompiled => (code_str, None),
    };

    if stdout.write_all(&[PHASE_EXECUTION_STARTED]).is_err() || stdout.flush().is_err() {
        return ExitCode::FAILURE;
    }

    let exec_result = match prewarmed.as_ref() {
        Some(engine) => execute_compiled(
            engine,
            &compiled_module,
            &input_str,
            &header.limits,
            deadline,
        ),
        None => match PrewarmedJsEngine::new() {
            Ok(engine) => {
                let engine_ref = prewarmed.insert(engine);
                execute_compiled(
                    engine_ref,
                    &compiled_module,
                    &input_str,
                    &header.limits,
                    deadline,
                )
            }
            Err(error) => Err(error),
        },
    };
    match exec_result {
        Ok((output_json, output_bytes, fuel_consumed)) => {
            let _ = write_ok(
                &mut stdout,
                &output_json,
                output_bytes,
                fuel_consumed,
                return_compiled.as_deref().map(str::as_bytes),
            );
        }
        Err(error) => {
            let _ = write_err(&mut stdout, error);
        }
    }
    // Single-use process exits immediately; let the OS reclaim QuickJS pages in O(1).
    std::mem::forget(prewarmed);
    ExitCode::SUCCESS
}
