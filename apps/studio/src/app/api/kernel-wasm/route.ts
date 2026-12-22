import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { checkSameOriginRequest } from '../../../lib/request-guard';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface CachedWasm {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

let cachedWasm: CachedWasm | null = null;

function isValidWasmHeader(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 8 &&
    buf[0] === 0x00 &&
    buf[1] === 0x61 &&
    buf[2] === 0x73 &&
    buf[3] === 0x6d &&
    buf[4] === 0x01 &&
    buf[5] === 0x00 &&
    buf[6] === 0x00 &&
    buf[7] === 0x00
  );
}

async function loadKernelWasm(): Promise<CachedWasm | null> {
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, '../../packages/kernel-wasm/dist/flows_kernel.wasm'),
    path.resolve(cwd, 'packages/kernel-wasm/dist/flows_kernel.wasm'),
    path.resolve(cwd, '../../target/wasm32-unknown-unknown/release/flows_kernel.wasm'),
    path.resolve(cwd, 'target/wasm32-unknown-unknown/release/flows_kernel.wasm'),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (
        cachedWasm &&
        cachedWasm.filePath === candidate &&
        cachedWasm.mtimeMs === info.mtimeMs &&
        cachedWasm.size === info.size
      ) {
        return cachedWasm;
      }
      const buf = await readFile(candidate);
      const bytes = new Uint8Array(buf);
      if (!isValidWasmHeader(bytes)) continue;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      cachedWasm = { filePath: candidate, mtimeMs: info.mtimeMs, size: info.size, sha256, bytes };
      return cachedWasm;
    } catch {
      continue;
    }
  }
  return null;
}

export async function GET(request: NextRequest): Promise<Response> {
  const blocked = checkSameOriginRequest(request.headers);
  if (blocked) return blocked;
  const wasm = await loadKernelWasm();
  if (!wasm) {
    return Response.json({ ok: false, error: 'kernel_wasm_unavailable' }, { status: 404 });
  }
  const etag = `"sha256:${wasm.sha256}"`;
  const ifNoneMatch = request.headers.get('if-none-match')?.trim();
  if (ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'no-cache',
        'X-Kernel-Wasm-Sha256': wasm.sha256,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  const copy = new Uint8Array(wasm.bytes.byteLength);
  copy.set(wasm.bytes);
  return new Response(copy, {
    status: 200,
    headers: {
      'Content-Type': 'application/wasm',
      'Cache-Control': 'no-cache',
      ETag: etag,
      'X-Kernel-Wasm-Sha256': wasm.sha256,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
