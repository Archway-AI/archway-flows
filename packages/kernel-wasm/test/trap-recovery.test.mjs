import assert from "node:assert/strict";
import { test } from "node:test";
import { initKernel, KernelError, loadKernel, MAX_WASM_INPUT_BYTES } from "../src/index.ts";

// Each export increments its own counter in linear memory before returning
// or executing WASM unreachable. All section sizes fit in one LEB128 byte.
function trappingModule(trap) {
  const section = (id, bytes) => [id, bytes.length, ...bytes];
  const field = (name, kind, index) => [name.length, ...Buffer.from(name), kind, index];
  const body = (index, result) => {
    const code = [
      0, 0x41, index, 0x41, index, 0x2d, 0, 0, 0x41, 1, 0x6a, 0x3a, 0, 0,
      ...(index === trap ? [0] : result), 0x0b,
    ];
    return [code.length, ...code];
  };
  const response = Buffer.from('{"ok":true,"value":"3"}');
  return Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [3, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 0x60, 2, 0x7f, 0x7f, 0]),
    ...section(3, [3, 0, 1, 2]),
    ...section(5, [1, 0, 1]),
    ...section(7, [4, ...field("memory", 2, 0), ...field("alloc", 0, 0),
      ...field("canonicalize_json", 0, 1), ...field("dealloc", 0, 2)]),
    ...section(10, [3, ...body(0, [0x41, 8]),
      // i64.const (32 << 32) | response.length
      ...body(1, [0x42, response.length | 0x80, 0x80, 0x80, 0x80, 0x80, 4]), ...body(2, [])]),
    ...section(11, [1, 0, 0x41, 32, 0x0b, response.length, ...response]),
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
