import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { AGENT_TASK_QUEUE } from './index.js';
import { isObject } from '@archwayai/flows-extensions';
import { runBoundedAgent, type AgentRunRequest } from './runner.js';
import { runAgentLoop, type AgentLoopDeps, type AgentLoopRequest } from './agent-loop.js';
import { assertSafeObject } from './util.js';
type Body = string | Uint8Array;
export function signInternalRequest(method: string, path: string, rawBody: Body, secret: string, timestampSec: number): string {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0 || !secret) throw new Error('Invalid signature parameters');
  const digest = createHmac('sha256', secret).update(`${timestampSec}.${method.toUpperCase()} ${path}\n`).update(rawBody).digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}
export function verifyInternalSignature(method: string, path: string, rawBody: Body, signatureHeader: string | null | undefined, secret: string, options: { nowSec?: number; toleranceSec?: number } = {}): boolean {
  if (!secret || !signatureHeader) return false;
  let timestamp: number | undefined; let count = 0; const signatures: string[] = [];
  for (const part of signatureHeader.split(',')) { const pos = part.indexOf('='); if (pos < 1) continue; const key = part.slice(0, pos).trim(), value = part.slice(pos + 1).trim(); if (key === 't') { if (++count > 1 || !/^\d+$/.test(value)) return false; timestamp = Number(value); } else if (key === 'v1' && /^[a-f0-9]{64}$/i.test(value)) signatures.push(value); }
  const now = options.nowSec ?? Math.floor(Date.now() / 1000), tolerance = options.toleranceSec ?? 300;
  if (timestamp === undefined || !Number.isSafeInteger(timestamp) || !Number.isFinite(now) || !Number.isFinite(tolerance) || tolerance < 0 || Math.abs(now - timestamp) > tolerance) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${method.toUpperCase()} ${path}\n`).update(rawBody).digest();
  return signatures.some(hex => timingSafeEqual(Buffer.from(hex, 'hex'), expected));
}
export interface AgentActivityServerOptions { internalAuthSecret: string; deps: AgentLoopDeps; maxBodyBytes?: number; nowSec?: number | (() => number); toleranceSec?: number; maxConcurrentRuns?: number }
export function createAgentActivityServer(options: AgentActivityServerOptions): http.Server {
  if (!options.internalAuthSecret?.trim()) throw new Error('Internal authentication secret is required');
  const maxConcurrent = options.maxConcurrentRuns ?? 16;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('Invalid concurrency limit');
  const replay = new Map<string, number>(); let active = 0;
  const server = http.createServer(async (req, res) => {
    const send = (status: number, value: unknown, headers: Record<string, string> = {}) => { if (res.headersSent) return; res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    const reject = (status: number, value: Record<string, unknown>): void => send(status, { ...value, preExecution: true, completedActionIds: [], uncertainActionIds: [] });
    try {
      let parsedUrl: URL;
      try { parsedUrl = new URL(req.url ?? '/', 'http://localhost'); } catch { reject(400, { ok: false, error: 'invalid_url' }); return; }
      const path = parsedUrl.pathname;
      if (path === '/healthz' && req.method === 'GET' && !parsedUrl.search) { send(200, { ok: true, service: 'archway-flows-agent-worker', taskQueue: AGENT_TASK_QUEUE }); return; }
      if (path !== '/activities/agent.run' || parsedUrl.search) { reject(404, { ok: false, error: 'not_found' }); return; }
      if (req.method !== 'POST') { reject(405, { ok: false, error: 'method_not_allowed' }); return; }
      const length = req.headers['content-length'];
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > (options.maxBodyBytes ?? 1024 * 1024))) { reject(413, { ok: false, error: 'payload_too_large' }); req.resume(); return; }
      const chunks: Buffer[] = []; let size = 0;
      try { for await (const chunk of req) { const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length; if (size > (options.maxBodyBytes ?? 1024 * 1024)) { reject(413, { ok: false, error: 'payload_too_large' }); req.resume(); return; } chunks.push(bytes); } } catch { reject(400, { ok: false, error: 'invalid_body' }); return; }
      const body = Buffer.concat(chunks); const sig = req.headers['x-archway-internal-signature'];
      const nowSec = typeof options.nowSec === 'function' ? options.nowSec() : options.nowSec;
      if (!verifyInternalSignature('POST', path, body, typeof sig === 'string' ? sig : undefined, options.internalAuthSecret, { nowSec, toleranceSec: options.toleranceSec })) { reject(401, { ok: false, error: 'unauthorized' }); return; }
      const org = req.headers['x-archway-org-id']; if (typeof org !== 'string' || !org.trim()) { reject(401, { ok: false, error: 'missing_org_id' }); return; }
      let input: unknown; try { input = JSON.parse(body.toString('utf8')) as unknown; } catch { reject(400, { ok: false, error: 'invalid_json' }); return; }
      if (!isObject(input) || !assertSafeObject(input)) { reject(400, { ok: false, error: 'invalid_json' }); return; }
      if (input.orgId !== org) { reject(403, { ok: false, code: 'AGENT_TENANT_MISMATCH', error: 'tenant_mismatch' }); return; }
      const requestId = req.headers['x-archway-request-id'];
      if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256)) { reject(400, { ok: false, error: 'invalid_request_id' }); return; }
      const timestamp = String(sig).split(',').map(part => part.split('=').map(value => value.trim())).find(([key]) => key === 't')![1]!;
      const signatureKey = `sig:${createHash('sha256').update(String(Number(timestamp))).update('\nPOST ').update(path).update('\n').update(body).digest('hex')}`;
      const keys = [signatureKey, ...(requestId ? [`id:${requestId}`] : [])];
      const now = Date.now(); for (const [key, expires] of replay) if (expires <= now) replay.delete(key);
      if (keys.some(key => replay.has(key))) { send(409, { ok: false, error: 'replay_detected' }); return; }
      if (active >= maxConcurrent || replay.size + keys.length > 10_000) { reject(503, { ok: false, error: 'capacity_exceeded' }); return; }
      for (const key of keys) replay.set(key, now + 600_000);
      active++;
      const disconnect = new AbortController();
      const onClose = (): void => { if (!res.writableEnded) disconnect.abort(); };
      res.on('close', onClose);
      try {
        const result = input.mode === 'agent_loop'
          ? await runAgentLoop(input as unknown as AgentLoopRequest, options.deps, { signal: disconnect.signal })
          : await runBoundedAgent(input as unknown as AgentRunRequest, options.deps, { signal: disconnect.signal });
        send(200, result, { 'x-archway-trace-id': result.traceId });
      } finally { active--; res.off('close', onClose); }
    } catch { send(500, { ok: false, error: 'internal_error' }); }
  });
  server.headersTimeout = 10_000; server.requestTimeout = 30_000;
  return server;
}
