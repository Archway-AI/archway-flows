import assert from "node:assert/strict";
import { test } from "node:test";
import { initKernel, KernelError, loadKernel, MAX_WASM_INPUT_BYTES } from "../src/index.ts";

const WASM_MAGIC_AND_VERSION = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const SECTION_TYPE = 1;
const SECTION_FUNCTION = 3;
const SECTION_MEMORY = 5;
const SECTION_EXPORT = 7;
const SECTION_CODE = 10;
const SECTION_DATA = 11;
const TYPE_FUNC = 0x60;
const TYPE_I32 = 0x7f;
const TYPE_I64 = 0x7e;
const EXPORT_FUNC = 0x00;
const EXPORT_MEMORY = 0x02;
const OP_UNREACHABLE = 0x00;
const OP_END = 0x0b;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_STORE8 = 0x3a;
const OP_I32_CONST = 0x41;
const OP_I64_CONST = 0x42;
const OP_I32_ADD = 0x6a;

function uleb128(value) {
  const out = [];
  let n = value;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return out;
}

function sleb128BigInt(value) {
  const out = [];
  let n = BigInt(value);
  for (;;) {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    const done = (n === 0n && (byte & 0x40) === 0) || (n === -1n && (byte & 0x40) !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}

function i64Const(value) {
  return [OP_I64_CONST, ...sleb128BigInt(value)];
}

function trappingModule(trap) {
  const section = (id, bytes) => [id, ...uleb128(bytes.length), ...bytes];
  const exportEntry = (name, kind, index) => {
    const encoded = Buffer.from(name);
    return [...uleb128(encoded.length), ...encoded, kind, ...uleb128(index)];
  };
  const body = (index, result) => {
    const code = [
      0,
      OP_I32_CONST, ...sleb128BigInt(index),
      OP_I32_CONST, ...sleb128BigInt(index),
      OP_I32_LOAD8_U, 0, 0,
      OP_I32_CONST, 1,
      OP_I32_ADD,
      OP_I32_STORE8, 0, 0,
      ...(index === trap ? [OP_UNREACHABLE] : result),
      OP_END,
    ];
    return [...uleb128(code.length), ...code];
  };
  const responseOffset = 32;
  const response = Buffer.from('{"ok":true,"value":"3"}');
  const packedSlice = (BigInt(responseOffset) << 32n) | BigInt(response.length);
  return Uint8Array.of(
    ...WASM_MAGIC_AND_VERSION,
    ...section(SECTION_TYPE, [
      3,
      TYPE_FUNC, 1, TYPE_I32, 1, TYPE_I32,
      TYPE_FUNC, 2, TYPE_I32, TYPE_I32, 1, TYPE_I64,
      TYPE_FUNC, 2, TYPE_I32, TYPE_I32, 0,
    ]),
    ...section(SECTION_FUNCTION, [3, 0, 1, 2]),
    ...section(SECTION_MEMORY, [1, 0, 1]),
    ...section(SECTION_EXPORT, [
      4,
      ...exportEntry("memory", EXPORT_MEMORY, 0),
      ...exportEntry("alloc", EXPORT_FUNC, 0),
      ...exportEntry("canonicalize_json", EXPORT_FUNC, 1),
      ...exportEntry("dealloc", EXPORT_FUNC, 2),
    ]),
    ...section(SECTION_CODE, [
      3,
      ...body(0, [OP_I32_CONST, 8]),
      ...body(1, i64Const(packedSlice)),
      ...body(2, []),
    ]),
    ...section(SECTION_DATA, [
      1, 0, OP_I32_CONST, ...sleb128BigInt(responseOffset), OP_END,
      ...uleb128(response.length), ...response,
    ]),
  );
}

const trapped = error => error instanceof KernelError && error.code === "KERNEL_TRAPPED";

test("a trap stops all exports, including cleanup, and evicts only the poisoned singleton", async t => {
  const spy = t.mock.method(WebAssembly, "instantiate");
  for (const stage of [0, 1, 2]) {
    const kernel = await initKernel(trappingModule(stage));
    const { instance } = await spy.mock.calls.at(-1).result;
    const counts = new Uint8Array(instance.exports.memory.buffer, 0, 3);
    if (stage === 0) {
      assert.throws(() => kernel.canonicalJson("x".repeat(MAX_WASM_INPUT_BYTES + 1)),
        error => error instanceof KernelError && error.code === "INPUT_TOO_LARGE");
      assert.deepEqual([...counts], [0, 0, 0]);
      assert.equal(await initKernel(), kernel);
    }
    assert.throws(() => kernel.canonicalJson(3), trapped);
    assert.throws(() => kernel.canonicalJson(3), trapped);
    assert.throws(() => kernel.validateFlow(undefined), trapped);
    assert.deepEqual([...counts], [1, Number(stage >= 1), Number(stage === 2)]);
  }
  const recovered = await initKernel();
  assert.equal(recovered.canonicalJson({ ready: true }), '{"ready":true}');
  const independent = await loadKernel(trappingModule(1));
  const reentrant = {
    get value() {
      assert.throws(() => independent.canonicalJson(3), trapped);
      return 3;
    },
  };
  assert.throws(() => independent.validateFlow(reentrant), trapped);
  assert.equal(await initKernel(), recovered);
});
