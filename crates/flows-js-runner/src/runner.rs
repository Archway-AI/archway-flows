use crate::compiler::compile_js_source;
use flows_sandbox::{
    HARD_MAX_INPUT_BYTES, HARD_MAX_MODULE_BYTES, SandboxError, SandboxLimits,
    js_protocol::{
        MAX_HEADER_BYTES, PHASE_EXECUTION_STARTED, PHASE_READY, PHASE_RESPONSE, PROTOCOL_MAGIC,
        RunnerMode, RunnerRequestHeader, RunnerResponseMeta, SandboxFailure, max_compiled_bytes,
        remaining_deadline, sanitize_diagnostic, serialize_bounded, validate_js_sizes,
        validate_output,
    },
};
use rquickjs::{
    Context, Ctx, Error as JsError, Function, Module, Object, Runtime, Value as JsValue,
    context::intrinsic,
    function::This,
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

/// Pure zero-I/O standard web primitives installed in every sandbox isolate:
/// bounded `console` (max 64 lines / 16 KiB), `atob`, `btoa`, `TextEncoder`,
/// `TextDecoder`, `URLSearchParams`, and `URL`.
/// Heavier web classes are materialized lazily on first access so simple
/// scripts pay minimal baseline heap overhead.
const PRELUDE_JS: &str = r##"(function() {
  const MAX_CONSOLE_LINES = 64;
  const MAX_CONSOLE_BYTES = 16384;
  let consoleLines = 0;
  let consoleBytes = 0;
  const sink = (...args) => {
    if (consoleLines >= MAX_CONSOLE_LINES || consoleBytes >= MAX_CONSOLE_BYTES) return;
    let line = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) line += " ";
      const a = args[i];
      if (typeof a === "string") line += a;
      else {
        try { line += typeof a === "object" && a !== null ? JSON.stringify(a) : String(a); }
        catch { line += "[unserializable]"; }
      }
      if (line.length > MAX_CONSOLE_BYTES - consoleBytes) {
        line = line.slice(0, MAX_CONSOLE_BYTES - consoleBytes);
        break;
      }
    }
    consoleLines++;
    consoleBytes += line.length;
  };
  Object.defineProperty(globalThis, "console", {
    value: Object.freeze({ log: sink, info: sink, warn: sink, error: sink }),
    writable: true,
    enumerable: false,
    configurable: true,
  });

  function installWebHelpers() {
    const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const B64_INV = new Int16Array(128).fill(-1);
    for (let i = 0; i < B64.length; i++) B64_INV[B64.charCodeAt(i)] = i;

    function btoa(input) {
      const str = String(input);
      let out = "";
      for (let i = 0; i < str.length; i += 3) {
        const a = str.charCodeAt(i);
        const hasB = i + 1 < str.length;
        const hasC = i + 2 < str.length;
        const b = hasB ? str.charCodeAt(i + 1) : 0;
        const c = hasC ? str.charCodeAt(i + 2) : 0;
        if (a > 0xff || b > 0xff || c > 0xff) throw new Error("btoa: character out of Latin-1 range");
        const n = (a << 16) | (b << 8) | c;
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (hasB ? B64[(n >> 6) & 63] : "=") + (hasC ? B64[n & 63] : "=");
      }
      return out;
    }

    function atob(input) {
      const cleaned = String(input).replace(/[\t\n\f\r ]+/g, "");
      let len = cleaned.length;
      if (len % 4 === 1) throw new Error("atob: invalid base64 length");
      let pad = 0;
      if (cleaned.endsWith("==")) { pad = 2; len -= 2; }
      else if (cleaned.endsWith("=")) { pad = 1; len -= 1; }
      if (pad > 0 && cleaned.length % 4 !== 0) throw new Error("atob: invalid padding");
      let out = "", buf = 0, bits = 0;
      for (let i = 0; i < len; i++) {
        const code = cleaned.charCodeAt(i);
        const val = code < 128 ? B64_INV[code] : -1;
        if (val < 0) throw new Error("atob: invalid base64 character");
        buf = (buf << 6) | val;
        bits += 6;
        if (bits >= 8) { bits -= 8; out += String.fromCharCode((buf >> bits) & 0xff); }
      }
      return out;
    }

    class TextEncoder {
      get encoding() { return "utf-8"; }
      encode(input = "") {
        const str = String(input), bytes = [];
        for (let i = 0; i < str.length; i++) {
          let cp = str.charCodeAt(i);
          if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00); i++; }
            else cp = 0xfffd;
          } else if (cp >= 0xdc00 && cp <= 0xdfff) cp = 0xfffd;
          if (cp < 0x80) bytes.push(cp);
          else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
          else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        }
        return new Uint8Array(bytes);
      }
    }

    class TextDecoder {
      constructor(label = "utf-8") {
        const norm = String(label).trim().toLowerCase();
        if (norm !== "utf-8" && norm !== "utf8" && norm !== "unicode-1-1-utf-8") {
          throw new RangeError("Unsupported encoding: " + label);
        }
        this._encoding = "utf-8";
      }
      get encoding() { return this._encoding; }
      decode(input) {
        if (input === undefined || input === null) return "";
        let bytes;
        if (input instanceof Uint8Array) bytes = input;
        else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
        else throw new TypeError("TextDecoder.decode requires a BufferSource");
        let out = "", i = 0;
        while (i < bytes.length) {
          const b0 = bytes[i++];
          if (b0 < 0x80) out += String.fromCharCode(b0);
          else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
            const b1 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80) { out += "\ufffd"; continue; }
            const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
            out += cp >= 0x80 ? String.fromCharCode(cp) : "\ufffd";
          } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
            const b1 = bytes[i++], b2 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) { out += "\ufffd"; continue; }
            const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
            out += cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCharCode(cp) : "\ufffd";
          } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
            const b1 = bytes[i++], b2 = bytes[i++], b3 = bytes[i++];
            if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) { out += "\ufffd"; continue; }
            const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
            if (cp >= 0x10000 && cp <= 0x10ffff) {
              const o = cp - 0x10000;
              out += String.fromCharCode(0xd800 + (o >> 10), 0xdc00 + (o & 0x3ff));
            } else out += "\ufffd";
          } else out += "\ufffd";
        }
        return out;
      }
    }

    const decForm = (s) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; } };
    const encForm = (s) => encodeURIComponent(String(s)).replace(/%20/g, "+").replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

    class URLSearchParams {
      constructor(init = "", onChange = null) {
        this._entries = [];
        this._onChange = typeof onChange === "function" ? onChange : null;
        if (typeof init === "string") {
          const q = init.startsWith("?") ? init.slice(1) : init;
          if (q.length > 0) {
            for (const part of q.split("&")) {
              if (!part) continue;
              const eq = part.indexOf("=");
              this._entries.push(eq === -1 ? [decForm(part), ""] : [decForm(part.slice(0, eq)), decForm(part.slice(eq + 1))]);
            }
          }
        } else if (init instanceof URLSearchParams) {
          for (const [k, v] of init._entries) this._entries.push([k, v]);
        } else if (Array.isArray(init)) {
          for (const pair of init) {
            if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("URLSearchParams pair must have 2 elements");
            this._entries.push([String(pair[0]), String(pair[1])]);
          }
        } else if (init && typeof init === "object") {
          for (const k of Object.keys(init)) this._entries.push([String(k), String(init[k])]);
        }
      }
      _notify() { if (this._onChange) this._onChange(); }
      get size() { return this._entries.length; }
      append(name, value) { this._entries.push([String(name), String(value)]); this._notify(); }
      delete(name, value) {
        const n = String(name), hasVal = value !== undefined, v = hasVal ? String(value) : "";
        this._entries = this._entries.filter(([k, val]) => !(k === n && (!hasVal || val === v)));
        this._notify();
      }
      get(name) { const n = String(name); for (const [k, v] of this._entries) if (k === n) return v; return null; }
      getAll(name) { const n = String(name); return this._entries.filter(([k]) => k === n).map(([, v]) => v); }
      has(name, value) {
        const n = String(name), hasVal = value !== undefined, v = hasVal ? String(value) : "";
        return this._entries.some(([k, val]) => k === n && (!hasVal || val === v));
      }
      set(name, value) {
        const n = String(name), v = String(value);
        let replaced = false;
        const next = [];
        for (const e of this._entries) {
          if (e[0] === n) { if (!replaced) { next.push([n, v]); replaced = true; } }
          else next.push(e);
        }
        if (!replaced) next.push([n, v]);
        this._entries = next;
        this._notify();
      }
      sort() { this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); this._notify(); }
      keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
      values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
      entries() { return this._entries.map(([k, v]) => [k, v])[Symbol.iterator](); }
      [Symbol.iterator]() { return this.entries(); }
      forEach(cb, thisArg) { for (const [k, v] of this._entries) cb.call(thisArg, v, k, this); }
      toString() { return this._entries.map(([k, v]) => encForm(k) + "=" + encForm(v)).join("&"); }
    }

    const DEFAULT_PORTS = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };
    function normPath(path) {
      const out = [];
      for (const seg of path.split("/")) {
        if (seg === "..") { if (out.length > 1) out.pop(); }
        else if (seg !== "." || out.length === 0) out.push(seg);
      }
      let res = out.join("/");
      return res.startsWith("/") ? res : "/" + res;
    }

    class URL {
      constructor(input, base) {
        let raw = String(input).trim();
        const absRe = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;
        let m = absRe.exec(raw);
        if (!m) {
          if (base === undefined) throw new TypeError("Invalid URL: " + raw);
          const b = base instanceof URL ? base : new URL(base);
          if (raw.startsWith("//")) raw = b.protocol + raw;
          else if (raw.startsWith("/")) raw = b.protocol + "//" + b.host + raw;
          else if (raw.startsWith("?")) raw = b.protocol + "//" + b.host + b.pathname + raw;
          else if (raw.startsWith("#")) raw = b.protocol + "//" + b.host + b.pathname + b.search + raw;
          else raw = b.protocol + "//" + b.host + normPath(b.pathname.slice(0, b.pathname.lastIndexOf("/") + 1) + raw);
          m = absRe.exec(raw);
          if (!m) throw new TypeError("Invalid URL");
        }
        this.protocol = m[1].toLowerCase() + ":";
        const hasSlashes = Boolean(m[2]);
        const authority = m[3] || "";
        this.username = ""; this.password = ""; this.hostname = ""; this.port = "";
        if (hasSlashes) {
          if (!authority) throw new TypeError("Invalid URL: missing host");
          const at = authority.lastIndexOf("@");
          const hp = at >= 0 ? authority.slice(at + 1) : authority;
          if (at >= 0) {
            const ui = authority.slice(0, at), c = ui.indexOf(":");
            if (c >= 0) { this.username = ui.slice(0, c); this.password = ui.slice(c + 1); }
            else this.username = ui;
          }
          if (hp.startsWith("[")) {
            const end = hp.indexOf("]");
            if (end < 0) throw new TypeError("Invalid URL: malformed IPv6 host");
            this.hostname = hp.slice(0, end + 1).toLowerCase();
            if (hp[end + 1] === ":") this.port = hp.slice(end + 2);
          } else {
            const c = hp.lastIndexOf(":");
            if (c >= 0) { this.hostname = hp.slice(0, c).toLowerCase(); this.port = hp.slice(c + 1); }
            else this.hostname = hp.toLowerCase();
          }
          if (!this.hostname) throw new TypeError("Invalid URL: empty hostname");
          if (this.port && !/^\d+$/.test(this.port)) throw new TypeError("Invalid URL: invalid port");
          if (DEFAULT_PORTS[this.protocol] === this.port) this.port = "";
        }
        this.pathname = hasSlashes ? (m[4] ? normPath(m[4]) : "/") : (m[4] || "");
        this._search = m[5] && m[5] !== "?" ? m[5] : "";
        this.hash = m[6] && m[6] !== "#" ? m[6] : "";
        this._hasSlashes = hasSlashes;
        this.searchParams = new URLSearchParams(this._search, () => {
          const s = this.searchParams.toString();
          this._search = s ? "?" + s : "";
        });
      }
      get host() { return this.port ? this.hostname + ":" + this.port : this.hostname; }
      get origin() { return DEFAULT_PORTS[this.protocol] ? this.protocol + "//" + this.host : "null"; }
      get search() { return this._search; }
      set search(val) {
        const s = String(val);
        this._search = s ? (s.startsWith("?") ? s : "?" + s) : "";
        this.searchParams = new URLSearchParams(this._search, () => {
          const str = this.searchParams.toString();
          this._search = str ? "?" + str : "";
        });
      }
      get href() {
        const auth = this.username ? this.username + (this.password ? ":" + this.password : "") + "@" : "";
        return this.protocol + (this._hasSlashes ? "//" + auth + this.host : "") + this.pathname + this._search + this.hash;
      }
      toString() { return this.href; }
      toJSON() { return this.href; }
    }

    const exportsMap = { atob, btoa, TextEncoder, TextDecoder, URLSearchParams, URL };
    for (const [k, v] of Object.entries(exportsMap)) {
      Object.defineProperty(globalThis, k, { value: v, writable: true, enumerable: false, configurable: true });
    }
    return exportsMap;
  }

  let installed = null;
  for (const name of ["atob", "btoa", "TextEncoder", "TextDecoder", "URLSearchParams", "URL"]) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get() {
        if (!installed) installed = installWebHelpers();
        return installed[name];
      },
      set(v) {
        Object.defineProperty(globalThis, name, { value: v, writable: true, enumerable: false, configurable: true });
      },
    });
  }
})();
"##;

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

#[derive(Clone, PartialEq, Eq)]
enum InternalExecErr {
    Error(SandboxFailure),
    NullException,
}

impl From<SandboxError> for InternalExecErr {
    fn from(err: SandboxError) -> Self {
        Self::Error(SandboxFailure::new(err))
    }
}

impl From<SandboxFailure> for InternalExecErr {
    fn from(err: SandboxFailure) -> Self {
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
    {
        match obj.get::<_, String>("message") {
            Ok(msg)
                if matches!(
                    msg.as_str(),
                    "out of memory" | "out of memory in regexp execution" | "string too long"
                ) =>
            {
                return true;
            }
            Err(JsError::Allocation) => return true,
            _ => {}
        }
    }
    false
}

fn extract_js_exception_detail<'js>(
    caught: &JsValue<'js>,
    get_own_prop_desc: Option<&Function<'js>>,
) -> Option<String> {
    if let Some(s) = caught.as_string() {
        return s.to_string().ok().and_then(|raw| sanitize_diagnostic(&raw));
    }
    let obj = caught.as_object()?;
    let read_own_string = |target: Object<'js>, key: &str| -> Option<String> {
        let get_desc = get_own_prop_desc?;
        let desc_val: JsValue<'js> = get_desc.call((target, key)).ok()?;
        let desc = desc_val.as_object()?;
        if desc.contains_key("get").unwrap_or(true) || !desc.contains_key("value").unwrap_or(false)
        {
            return None;
        }
        desc.get::<_, JsValue<'js>>("value")
            .ok()?
            .as_string()?
            .to_string()
            .ok()
    };
    let name = read_own_string(obj.clone(), "name").or_else(|| {
        obj.get_prototype()
            .and_then(|proto| read_own_string(proto, "name"))
    });
    let message = read_own_string(obj.clone(), "message");
    let raw = match (name, message) {
        (Some(n), Some(m)) if !n.is_empty() && !m.is_empty() => format!("{n}: {m}"),
        (_, Some(m)) if !m.is_empty() => m,
        (Some(n), _) if !n.is_empty() => n,
        _ => return None,
    };
    sanitize_diagnostic(&raw)
}

fn map_js_error<'js>(
    ctx: &Ctx<'js>,
    err: JsError,
    phase: ExecPhase,
    internal_error_proto: Option<&Object<'js>>,
    get_own_prop_desc: Option<&Function<'js>>,
    deadline: Instant,
    reason: &AtomicU8,
) -> InternalExecErr {
    if let Err(budget_err) = check_deadline(deadline, reason) {
        return InternalExecErr::Error(SandboxFailure::new(budget_err));
    }
    match err {
        JsError::Allocation => {
            InternalExecErr::Error(SandboxFailure::new(SandboxError::MemoryLimitExceeded))
        }
        JsError::Resolving { .. } | JsError::Loading { .. } => {
            InternalExecErr::Error(SandboxFailure::new(SandboxError::DisallowedImport))
        }
        JsError::Exception => {
            let caught = ctx.catch();
            if caught.is_null() {
                return InternalExecErr::NullException;
            }
            if is_engine_oom(&caught, internal_error_proto) {
                return InternalExecErr::Error(SandboxFailure::new(
                    SandboxError::MemoryLimitExceeded,
                ));
            }
            let detail = extract_js_exception_detail(&caught, get_own_prop_desc);
            let code = match phase {
                ExecPhase::CompileModule => SandboxError::CompilationFailed,
                ExecPhase::ParseInput | ExecPhase::EvaluateModule | ExecPhase::CallEntry => {
                    SandboxError::Trap
                }
                ExecPhase::ExtractOutput => SandboxError::InvalidOutputJson,
            };
            InternalExecErr::Error(SandboxFailure::with_detail(code, detail))
        }
        _ => InternalExecErr::Error(SandboxFailure::new(match phase {
            ExecPhase::CompileModule => SandboxError::CompilationFailed,
            ExecPhase::ExtractOutput => SandboxError::InvalidOutputJson,
            _ => SandboxError::Trap,
        })),
    }
}

struct ExtractState<'a, 'js> {
    ctx: &'a Ctx<'js>,
    object_proto: Object<'js>,
    array_proto: Object<'js>,
    date_proto: Object<'js>,
    date_to_iso_string: Function<'js>,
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
                        Some(&self.get_own_prop_desc),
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
                Some(&self.get_own_prop_desc),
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
            let mut own_index_count = 0usize;
            for key_res in obj.own_keys::<String>(Filter::new().string()) {
                check_deadline(self.deadline, self.reason)?;
                let key = key_res.map_err(|err| {
                    map_js_error(
                        self.ctx,
                        err,
                        ExecPhase::ExtractOutput,
                        self.internal_error_proto.as_ref(),
                        Some(&self.get_own_prop_desc),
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
            if obj
                .get_prototype()
                .as_ref()
                .is_some_and(|p| p.as_value() == self.date_proto.as_value())
            {
                if obj
                    .own_keys::<JsValue<'js>>(Filter::new().string().symbol())
                    .next()
                    .is_some()
                {
                    return Err(SandboxError::InvalidOutputJson.into());
                }
                let iso: String = self
                    .date_to_iso_string
                    .call((This(obj),))
                    .map_err(|_| SandboxError::InvalidOutputJson)?;
                self.bump_node(iso.len().saturating_add(2))?;
                return Ok(Value::String(iso));
            }
            match obj.get_prototype() {
                None => {}
                Some(proto) if proto.as_value() == self.object_proto.as_value() => {}
                Some(_) => return Err(SandboxError::InvalidOutputJson.into()),
            }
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
                            Some(&self.get_own_prop_desc),
                            self.deadline,
                            self.reason,
                        )
                    })?;
                    if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                        return Err(SandboxError::UnsafeOutputKey.into());
                    }
                    let child = self.read_enumerable_data_property(&obj, &key)?;
                    if child.is_undefined() {
                        continue;
                    }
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
        context.with(|ctx| -> Result<(), SandboxError> {
            ctx.eval::<(), _>(PRELUDE_JS)
                .map_err(|_| SandboxError::Trap)?;
            Ok(())
        })?;
        runtime.run_gc();
        Ok(Self { runtime, context })
    }
}

fn execute_compiled(
    engine: &PrewarmedJsEngine,
    compiled_module: &str,
    input_json: &str,
    limits: &SandboxLimits,
    deadline: Instant,
) -> Result<(Vec<u8>, usize, u64), SandboxFailure> {
    let reason = Arc::new(AtomicU8::new(INTERRUPT_NONE));
    check_deadline(deadline, &reason)?;

    let PrewarmedJsEngine { runtime, context } = engine;
    let baseline_bytes = usize::try_from(runtime.memory_usage().malloc_size).unwrap_or(usize::MAX);
    if baseline_bytes > limits.max_memory_bytes {
        return Err(SandboxError::MemoryLimitExceeded.into());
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
        let date_ctor: Object<'_> = globals.get("Date").map_err(|_| SandboxError::Trap)?;
        let date_proto: Object<'_> = date_ctor.get("prototype").map_err(|_| SandboxError::Trap)?;
        let date_to_iso_string: Function<'_> = date_proto
            .get("toISOString")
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
                Some(&get_own_prop_desc),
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
                    Some(&get_own_prop_desc),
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
                Some(&get_own_prop_desc),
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
                Some(&get_own_prop_desc),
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
                Some(&get_own_prop_desc),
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
                Some(&get_own_prop_desc),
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
                Some(&get_own_prop_desc),
                deadline,
                &reason,
            )
        })?;
        check_deadline(deadline, &reason)?;

        let mut extractor = ExtractState {
            ctx: &ctx,
            object_proto,
            array_proto,
            date_proto,
            date_to_iso_string,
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
                return Err(SandboxError::MemoryLimitExceeded.into());
            }
            return Err(SandboxError::Trap.into());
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

fn write_err(stdout: &mut impl Write, failure: SandboxFailure) -> io::Result<()> {
    let meta = serde_json::to_vec(&RunnerResponseMeta::Err {
        error: failure.error,
        detail: failure.detail,
    })
    .map_err(io::Error::other)?;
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
        let _ = write_err(&mut stdout, SandboxError::InvalidLimits.into());
        return ExitCode::SUCCESS;
    }
    let max_code = match header.mode {
        RunnerMode::CompileAndRun => header.limits.max_module_bytes.min(HARD_MAX_MODULE_BYTES),
        RunnerMode::RunCompiled => max_compiled_bytes(header.limits.max_module_bytes),
    };
    if header.code_len > max_code {
        let _ = write_err(&mut stdout, SandboxError::ModuleTooLarge.into());
        return ExitCode::SUCCESS;
    }
    if header.input_len > header.limits.max_input_bytes.min(HARD_MAX_INPUT_BYTES) {
        let _ = write_err(&mut stdout, SandboxError::InputTooLarge.into());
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
        let _ = write_err(&mut stdout, SandboxError::CompilationFailed.into());
        return ExitCode::SUCCESS;
    };
    let Ok(input_str) = String::from_utf8(input_buf) else {
        let _ = write_err(&mut stdout, SandboxError::InputTooLarge.into());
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
                    let _ = write_err(&mut stdout, error.into());
                    return ExitCode::SUCCESS;
                }
                if Instant::now() >= deadline {
                    let _ = write_err(&mut stdout, SandboxError::TimedOut.into());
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
            Err(error) => Err(error.into()),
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
