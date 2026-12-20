export const MAX_WASM_INPUT_BYTES = 16 * 1024 * 1024;

export type Severity = "warning" | "error";

export interface ValidationIssue {
  code: string;
  severity: Severity;
  path: string;
  nodeId: string | null;
  message: string;
}

export interface ValidationReport {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

export interface ValidateFlowOptions {
  strictTools?: boolean;
}

export interface FlowsKernel {
  validateFlow(flow: unknown): ValidationReport;
  validateFlowWithSchemas(
    flow: unknown, schemas: Record<string, unknown>, opts?: ValidateFlowOptions,
  ): ValidationReport;
  evaluateFilter(filter: unknown, ctx: unknown): boolean;
  evaluateExpr(expr: string, ctx: unknown): unknown;
  canonicalJson(value: unknown): string;
  canonicalDigest(domain: string, value: unknown): string;
  toolDigest(tool: unknown): string;
}

export type KernelSource = BufferSource | URL | string | Response;

export class KernelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "KernelError";
    this.code = code;
  }
}

type Envelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };

type Operation =
  | "validate_flow_json"
  | "validate_flow_with_schemas_json"
  | "eval_filter_json"
  | "eval_expr_json"
  | "canonicalize_json"
  | "canonical_digest_json"
  | "tool_digest_json";

type KernelExports = Record<Operation, (ptr: number, len: number) => bigint> & {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
};

function tooLarge(): never {
  throw new KernelError("INPUT_TOO_LARGE", "Kernel input exceeds 100,000 values or 16 MiB");
}

function canonicalProperties(value: object): PropertyDescriptorMap {
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    throw new KernelError("INVALID_JSON", "Expected a plain object or array");
  }
  if (Object.getOwnPropertySymbols(value).length) {
    throw new KernelError("INVALID_JSON", "Symbol keys cannot be serialized");
  }
  const properties = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value) && Object.keys(properties).length !== value.length + 1) {
    throw new KernelError("INVALID_JSON", "Expected an array with only dense indices");
  }
  return properties;
}

function dataValue(desc: PropertyDescriptor | undefined): unknown {
  if (!desc?.enumerable || !("value" in desc)) {
    throw new KernelError("INVALID_JSON", "Expected an enumerable data property");
  }
  return desc.value;
}

function checkedJson(input: unknown, strict: boolean): unknown {
  const ancestors = new Set<object>();
  let remaining = 100_000;
  let characters = MAX_WASM_INPUT_BYTES;

  function checkString(value: string) {
    characters -= value.length;
    if (characters < 0) tooLarge();
    if (/[\uD800-\uDFFF]/u.test(value)) {
      throw new KernelError("INVALID_UNICODE", "JSON contains a lone UTF-16 surrogate");
    }
  }

  function visit(value: unknown, depth: number): unknown {
    if (--remaining < 0) tooLarge();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      checkString(value);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value) ||
          (strict && (Object.is(value, -0) || Math.abs(value) > Number.MAX_SAFE_INTEGER))) {
        throw new KernelError("INVALID_NUMBER", "Number cannot cross the kernel JSON boundary");
      }
      return value;
    }
    if (typeof value !== "object") {
      throw new KernelError("INVALID_JSON", "Expected a JSON value");
    }
    if (depth >= 127 || ancestors.has(value)) {
      throw new KernelError("INVALID_JSON", "Cyclic or excessively nested JSON");
    }
    ancestors.add(value);
    if (Array.isArray(value) && value.length > remaining) tooLarge();
    const properties = strict ? canonicalProperties(value) : undefined;
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const child = properties ? dataValue(properties[i]) : value[i];
        items.push(visit(child, depth + 1));
      }
      ancestors.delete(value);
      return items;
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(properties ?? value)) {
      checkString(key);
      const child = properties ? dataValue(properties[key]) : (value as Record<string, unknown>)[key];
      out[key] = visit(child, depth + 1);
    }
    ancestors.delete(value);
    return out;
  }

  return visit(input, 0);
}

function wrap(wasm: KernelExports, onTrap?: () => void): FlowsKernel {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let poisoned = false;

  function checkInstance() {
    if (poisoned) throw new KernelError("KERNEL_TRAPPED", "Kernel instance has trapped");
  }

  function invoke<T>(run: () => T): T {
    checkInstance();
    try {
      return run();
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      poisoned = true;
      onTrap?.();
      throw new KernelError("KERNEL_TRAPPED", "Kernel instance trapped");
    }
  }

  function call<T>(operation: Operation, input: unknown): T {
    checkInstance();
    const strict = operation === "canonicalize_json" ||
      operation === "canonical_digest_json" || operation === "tool_digest_json";
    const json = JSON.stringify(checkedJson(input, strict));
    if (json.length > MAX_WASM_INPUT_BYTES) tooLarge();
    const bytes = encoder.encode(json);
    if (bytes.length > MAX_WASM_INPUT_BYTES) tooLarge();
    const ptr = invoke(() => wasm.alloc(bytes.length)) >>> 0;
    if (!ptr) throw new KernelError("ALLOCATION_FAILED", "Cannot allocate kernel input");
    try {
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const packed = BigInt.asUintN(64, invoke(() => wasm[operation](ptr, bytes.length)));
      const out = Number(packed >> 32n);
      const len = Number(packed & 0xffffffffn);
      if (!out) throw new KernelError("ALLOCATION_FAILED", "Cannot allocate kernel output");
      try {
        // Calling into Rust can grow memory and detach the input buffer.
        const view = new Uint8Array(wasm.memory.buffer, out, len);
        const result: Envelope<T> = JSON.parse(decoder.decode(view));
        if (!result.ok) throw new KernelError(result.error.code, result.error.message);
        return result.value;
      } finally {
        invoke(() => wasm.dealloc(out, len));
      }
    } finally {
      if (!poisoned) invoke(() => wasm.dealloc(ptr, bytes.length));
    }
  }

  return {
    validateFlow: flow => call<ValidationReport>("validate_flow_json", flow),
    validateFlowWithSchemas: (flow, schemas, options) => {
      const normalized = options && typeof options === "object" && !Array.isArray(options) &&
        "strictTools" in options && options.strictTools === undefined
        ? { ...options, strictTools: false }
        : options ?? {};
      return call<ValidationReport>("validate_flow_with_schemas_json", {
        flow, schemas, options: normalized,
      });
    },
    evaluateFilter: (filter, context) => call<boolean>("eval_filter_json", { filter, context }),
    evaluateExpr: (expr, context) => call("eval_expr_json", { expr, context }),
    canonicalJson: value => call<string>("canonicalize_json", value),
    canonicalDigest: (domain, value) => call<string>("canonical_digest_json", { domain, value }),
    toolDigest: tool => call<string>("tool_digest_json", tool),
  };
}

async function readSource(source: KernelSource): Promise<BufferSource> {
  if (typeof source === "string" || source instanceof URL) {
    const url = new URL(source, import.meta.url);
    if (url.protocol === "file:") {
      // Keep Node-only modules out of browser bundles and public types.
      const fsModule = "node:fs/promises";
      const urlModule = "node:url";
      const { readFile } = await import(fsModule);
      const { fileURLToPath } = await import(urlModule);
      const path = typeof source === "string" && !source.startsWith("file:")
        ? source
        : fileURLToPath(url);
      return readFile(path);
    }
    source = await fetch(url);
  }
  if (source instanceof Response) {
    if (!source.ok) throw new KernelError("HTTP_" + source.status, "Cannot fetch flows_kernel.wasm");
    return source.arrayBuffer();
  }
  return source;
}

async function findWasm(): Promise<BufferSource> {
  const locations = [
    "../dist/flows_kernel.wasm",
    "../wasm/flows_kernel.wasm",
    "../../../target/wasm32-unknown-unknown/release/flows_kernel.wasm",
  ];
  for (const location of locations) {
    try {
      return await readSource(new URL(location, import.meta.url));
    } catch (error) {
      if (!(error instanceof Error && "code" in error &&
          (error.code === "ENOENT" || error.code === "HTTP_404"))) throw error;
    }
  }
  throw new KernelError("WASM_NOT_FOUND", "Build flows-kernel for wasm32-unknown-unknown or supply a source");
}

async function instantiate(source?: KernelSource, onTrap?: () => void): Promise<FlowsKernel> {
  const bytes = source === undefined ? await findWasm() : await readSource(source);
  const { instance } = await WebAssembly.instantiate(bytes);
  return wrap(instance.exports as KernelExports, onTrap);
}

/** Instantiate an independent kernel. All methods are synchronous once loaded. */
export function loadKernel(source?: KernelSource): Promise<FlowsKernel> {
  return instantiate(source);
}

let singleton: Promise<FlowsKernel> | undefined;

/** Share in-flight initialization as well as the resulting instance. */
export function initKernel(source?: KernelSource): Promise<FlowsKernel> {
  if (singleton) return singleton;
  function invalidate() {
    if (singleton === pending) singleton = undefined;
  }
  const pending = instantiate(source, invalidate).catch(error => {
    invalidate();
    throw error;
  });
  singleton = pending;
  return pending;
}

export async function validateFlow(flow: unknown): Promise<ValidationReport> {
  return (await initKernel()).validateFlow(flow);
}

export async function validateFlowWithSchemas(
  flow: unknown, schemas: Record<string, unknown>, opts?: ValidateFlowOptions,
): Promise<ValidationReport> {
  return (await initKernel()).validateFlowWithSchemas(flow, schemas, opts);
}

export async function evaluateFilter(filter: unknown, ctx: unknown): Promise<boolean> {
  return (await initKernel()).evaluateFilter(filter, ctx);
}

export async function evaluateExpr(expr: string, ctx: unknown): Promise<unknown> {
  return (await initKernel()).evaluateExpr(expr, ctx);
}

export async function canonicalJson(value: unknown): Promise<string> {
  return (await initKernel()).canonicalJson(value);
}

export async function canonicalDigest(domain: string, value: unknown): Promise<string> {
  return (await initKernel()).canonicalDigest(domain, value);
}

export async function toolDigest(tool: unknown): Promise<string> {
  return (await initKernel()).toolDigest(tool);
}
