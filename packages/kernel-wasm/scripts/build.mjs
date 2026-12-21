import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = new URL("../", import.meta.url);
const root = new URL("../../", pkg);
const target = "wasm32-unknown-unknown";
execFileSync("cargo", ["build", "-p", "flows-kernel", "--target", target, "--release"], {
  cwd: root,
  stdio: "inherit",
});

mkdirSync(new URL("dist/", pkg), { recursive: true });
copyFileSync(
  resolve(fileURLToPath(root), process.env.CARGO_TARGET_DIR ?? "target", target, "release/flows_kernel.wasm"),
  new URL("dist/flows_kernel.wasm", pkg),
);

// Direct node invocations do not add node_modules/.bin to PATH.
let compiler;
try {
  compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
}
try {
  execFileSync(compiler ? process.execPath : "tsc", compiler ? [compiler] : [], {
    cwd: pkg,
    stdio: "inherit",
  });
} catch (error) {
  if (error.code !== "ENOENT" || compiler) throw error;
  console.warn("Install TypeScript to emit dist/index.js and dist/index.d.ts.");
}
