import { scanRawSecrets } from '@archwayai/flows-config';
import { cleanValue, raceAbort, safeUrl } from './util.js';
export type OtelAttributeValue = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[];
export type OtelAttributes = Record<string, OtelAttributeValue>;
export interface OtelSpan { kind?: 1 | 3; traceId: string; spanId: string; parentSpanId?: string; name: string; startTimeUnixNano: string; endTimeUnixNano: string; attributes: OtelAttributes; status?: { code: number; message?: string } }
export interface OtelSpanExporter { export(spans: readonly OtelSpan[]): Promise<void> | void }
export function sanitizeTelemetryString(value: string): string { return scanRawSecrets(value).length ? '[REDACTED]' : value; }
export function sanitizeTelemetryAttributes(attrs: OtelAttributes): OtelAttributes { const result = cleanValue(attrs); return result && typeof result === 'object' && !scanRawSecrets(result).length ? result as OtelAttributes : {}; }
function sanitizeSpan(span: OtelSpan): OtelSpan { return { kind: span.kind, traceId: sanitizeTelemetryString(span.traceId), spanId: sanitizeTelemetryString(span.spanId), parentSpanId: span.parentSpanId === undefined ? undefined : sanitizeTelemetryString(span.parentSpanId), name: sanitizeTelemetryString(span.name), startTimeUnixNano: sanitizeTelemetryString(span.startTimeUnixNano), endTimeUnixNano: sanitizeTelemetryString(span.endTimeUnixNano), attributes: sanitizeTelemetryAttributes(span.attributes), status: span.status ? { code: span.status.code, message: span.status.message === undefined ? undefined : sanitizeTelemetryString(span.status.message) } : undefined }; }
export class InMemoryOtelExporter implements OtelSpanExporter {
  private spans: OtelSpan[] = [];
  export(spans: readonly OtelSpan[]): void { this.spans.push(...spans.map(span => structuredClone(sanitizeSpan(span)))); }
  getSpans(): OtelSpan[] { return structuredClone(this.spans); }
  clear(): void { this.spans = []; }
}
export interface OtlpHttpJsonExporterOptions { endpoint: string; headers?: Readonly<Record<string, string>>; serviceName?: string; timeoutMs?: number; allowInsecureLocalhostForTests?: boolean; fetch?: typeof fetch; onError?: (error: unknown) => void }
export class OtlpHttpJsonExporter implements OtelSpanExporter {
  private readonly url: URL;
  constructor(private readonly options: OtlpHttpJsonExporterOptions) {
    this.url = safeUrl(options.endpoint, options.allowInsecureLocalhostForTests);
    const basePath = this.url.pathname.replace(/\/+$/, '');
    this.url.pathname = basePath.endsWith('/v1/traces') ? basePath : `${basePath}/v1/traces`;
    this.url.search = '';
    this.url.hash = '';
  }
  async export(spans: readonly OtelSpan[]): Promise<void> {
    const value = (v: OtelAttributeValue): unknown => Array.isArray(v) ? { arrayValue: { values: v.map(x => value(x)) } } : typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v };
    const finite = (v: OtelAttributeValue): boolean => Array.isArray(v) ? v.every(x => typeof x !== 'number' || Number.isFinite(x)) : typeof v !== 'number' || Number.isFinite(v);
    const attrs = (a: OtelAttributes) => Object.entries(a).filter(([, v]) => finite(v)).map(([key, v]) => ({ key, value: value(v) }));
    const validId = (v: string, size: number) => new RegExp(`^[0-9a-f]{${size}}$`).test(v) && !/^0+$/.test(v);
    const valid = (s: OtelSpan) => validId(s.traceId, 32) && validId(s.spanId, 16) && (s.parentSpanId === undefined || validId(s.parentSpanId, 16)) && /^\d{1,20}$/.test(s.startTimeUnixNano) && /^\d{1,20}$/.test(s.endTimeUnixNano);
    const payload = (batch: unknown[]) => JSON.stringify({ resourceSpans: [{ resource: { attributes: attrs(sanitizeTelemetryAttributes({ 'service.name': this.options.serviceName ?? 'archway-flows-agent-worker' })) }, scopeSpans: [{ scope: { name: 'archway.flows.agent', version: '0.1.0' }, spans: batch }] }] });
    try {
      let batch: unknown[] = [];
      const send = async () => {
        const signal = AbortSignal.timeout(this.options.timeoutMs ?? 5000);
        const response = await raceAbort((this.options.fetch ?? fetch)(this.url, { method: 'POST', redirect: 'error', signal, headers: { ...this.options.headers, 'content-type': 'application/json' }, body: payload(batch) }), signal);
        try { if (!response.ok) throw new Error('Trace export failed'); } finally { await response.body?.cancel().catch(() => {}); }
      };
      for (const original of spans) {
        if (!valid(original)) continue;
        const s = sanitizeSpan(original); const item = { ...s, kind: s.kind ?? 1, attributes: attrs(s.attributes) };
        if (batch.length && (batch.length >= 512 || Buffer.byteLength(payload([...batch, item])) > 1024 * 1024)) { await send(); batch = []; }
        if (Buffer.byteLength(payload([item])) <= 1024 * 1024) batch.push(item);
      }
      if (batch.length) await send();
    } catch { try { this.options.onError?.(new Error('Trace export failed')); } catch {} }
  }
}
