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

export interface FlowsKernel {
  validateFlow(flow: unknown): ValidationReport;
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

function checkString(value: string) {
  // In Unicode mode a valid pair is one code point outside this range.
  if (/[\uD800-\uDFFF]/u.test(value)) {
    throw new KernelError("INVALID_UNICODE", "JSON contains a lone UTF-16 surrogate");
  }
}

// Take a snapshot so getters and toJSON cannot alter checked values during
// serialization. Bound the walk by serde_json's container depth limit.
function checkedJson(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    checkString(value);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new KernelError("INVALID_NUMBER", "Number cannot cross the kernel JSON boundary");
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new KernelError("INVALID_JSON", "Expected a JSON value");
  }
  if (depth >= 127) {
    throw new KernelError("INVALID_JSON", "JSON nesting limit exceeded");
  }
  if (Array.isArray(value)) {
    return Array.from(value, item => checkedJson(item, depth + 1));
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    checkString(key);
    out[key] = checkedJson(item, depth + 1);
  }
  return out;
}

function wrap(wasm: KernelExports): FlowsKernel {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function call<T>(operation: Operation, input: unknown): T {
    const bytes = encoder.encode(JSON.stringify(checkedJson(input)));
    const ptr = wasm.alloc(bytes.length) >>> 0;
    if (!ptr) throw new KernelError("ALLOCATION_FAILED", "Cannot allocate kernel input");
    try {
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const packed = BigInt.asUintN(64, wasm[operation](ptr, bytes.length));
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
        wasm.dealloc(out, len);
      }
    } finally {
      wasm.dealloc(ptr, bytes.length);
    }
  }

  return {
    validateFlow: flow => call<ValidationReport>("validate_flow_json", flow),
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

/** Instantiate an independent kernel. All methods are synchronous once loaded. */
export async function loadKernel(source?: KernelSource): Promise<FlowsKernel> {
  const bytes = source === undefined ? await findWasm() : await readSource(source);
  const { instance } = await WebAssembly.instantiate(bytes);
  return wrap(instance.exports as KernelExports);
}

let singleton: Promise<FlowsKernel> | undefined;

/** Share in-flight initialization as well as the resulting instance. */
export function initKernel(source?: KernelSource): Promise<FlowsKernel> {
  return singleton ??= loadKernel(source).catch(error => {
    singleton = undefined;
    throw error;
  });
}

export async function validateFlow(flow: unknown): Promise<ValidationReport> {
  return (await initKernel()).validateFlow(flow);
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
