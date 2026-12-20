import { createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { AGENT_TASK_QUEUE } from './index.js';
import { isObject } from './json-schema.js';
import { runBoundedAgent, type AgentRunRequest, type AgentWorkerDeps } from './runner.js';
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
export interface AgentActivityServerOptions { internalAuthSecret: string; deps: AgentWorkerDeps; maxBodyBytes?: number; nowSec?: number | (() => number); toleranceSec?: number }
export function createAgentActivityServer(options: AgentActivityServerOptions): http.Server {
  if (!options.internalAuthSecret?.trim()) throw new Error('Internal authentication secret is required');
  return http.createServer(async (req, res) => {
    const send = (status: number, value: unknown, headers: Record<string, string> = {}) => { if (res.headersSent) return; res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
    try {
      let parsedUrl: URL;
      try { parsedUrl = new URL(req.url ?? '/', 'http://localhost'); } catch { send(400, { ok: false, error: 'invalid_url' }); return; }
      const path = parsedUrl.pathname;
      if (path === '/healthz' && req.method === 'GET' && !parsedUrl.search) { send(200, { ok: true, service: 'archway-flows-agent-worker', taskQueue: AGENT_TASK_QUEUE }); return; }
      if (path !== '/activities/agent.run' || parsedUrl.search) { send(404, { ok: false, error: 'not_found' }); return; }
      if (req.method !== 'POST') { send(405, { ok: false, error: 'method_not_allowed' }); return; }
      const chunks: Buffer[] = []; let size = 0;
      try { for await (const chunk of req) { const bytes = Buffer.from(chunk as Uint8Array); size += bytes.length; if (size > (options.maxBodyBytes ?? 1024 * 1024)) { send(413, { ok: false, error: 'payload_too_large' }); req.resume(); return; } chunks.push(bytes); } } catch { send(400, { ok: false, error: 'invalid_body' }); return; }
      const body = Buffer.concat(chunks); const sig = req.headers['x-archway-internal-signature'];
      const nowSec = typeof options.nowSec === 'function' ? options.nowSec() : options.nowSec;
      if (!verifyInternalSignature('POST', path, body, typeof sig === 'string' ? sig : undefined, options.internalAuthSecret, { nowSec, toleranceSec: options.toleranceSec })) { send(401, { ok: false, error: 'unauthorized' }); return; }
      const org = req.headers['x-archway-org-id']; if (typeof org !== 'string' || !org.trim()) { send(401, { ok: false, error: 'missing_org_id' }); return; }
      let input: unknown; try { input = JSON.parse(body.toString('utf8')) as unknown; } catch { send(400, { ok: false, error: 'invalid_json' }); return; }
      if (!isObject(input) || !assertSafeObject(input)) { send(400, { ok: false, error: 'invalid_json' }); return; }
      if (input.orgId !== org) { send(403, { ok: false, code: 'AGENT_TENANT_MISMATCH', error: 'tenant_mismatch' }); return; }
      const result = await runBoundedAgent(input as unknown as AgentRunRequest, options.deps); send(200, result, { 'x-archway-trace-id': result.traceId });
    } catch { send(500, { ok: false, error: 'internal_error' }); }
  });
}
