import { scanRawSecrets } from '@archwayai/flows-config';
import { cleanValue, raceAbort, safeUrl } from './util.js';
export type OtelAttributeValue = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[];
export type OtelAttributes = Record<string, OtelAttributeValue>;
export interface OtelSpan { traceId: string; spanId: string; parentSpanId?: string; name: string; startTimeUnixNano: string; endTimeUnixNano: string; attributes: OtelAttributes; status?: { code: number; message?: string } }
export interface OtelSpanExporter { export(spans: readonly OtelSpan[]): Promise<void> | void }
export function sanitizeTelemetryString(value: string): string { return scanRawSecrets(value).length ? '[REDACTED]' : value; }
export function sanitizeTelemetryAttributes(attrs: OtelAttributes): OtelAttributes { const result = cleanValue(attrs); return result && typeof result === 'object' && !scanRawSecrets(result).length ? result as OtelAttributes : {}; }
function sanitizeSpan(span: OtelSpan): OtelSpan { return { traceId: sanitizeTelemetryString(span.traceId), spanId: sanitizeTelemetryString(span.spanId), parentSpanId: span.parentSpanId === undefined ? undefined : sanitizeTelemetryString(span.parentSpanId), name: sanitizeTelemetryString(span.name), startTimeUnixNano: sanitizeTelemetryString(span.startTimeUnixNano), endTimeUnixNano: sanitizeTelemetryString(span.endTimeUnixNano), attributes: sanitizeTelemetryAttributes(span.attributes), status: span.status ? { code: span.status.code, message: span.status.message === undefined ? undefined : sanitizeTelemetryString(span.status.message) } : undefined }; }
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
    const value = (v: OtelAttributeValue): unknown => Array.isArray(v) ? { arrayValue: { values: v.map(x => value(x)) } } : typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
    const attrs = (a: OtelAttributes) => Object.entries(a).map(([key, v]) => ({ key, value: value(v) }));
    try {
      const payload = { resourceSpans: [{ resource: { attributes: attrs(sanitizeTelemetryAttributes({ 'service.name': this.options.serviceName ?? 'archway-flows-agent-worker' })) }, scopeSpans: [{ scope: { name: 'archway.flows.agent', version: '0.1.0' }, spans: spans.map(sanitizeSpan).map(s => ({ ...s, kind: 1, attributes: attrs(s.attributes) })) }] }] };
      const signal = AbortSignal.timeout(this.options.timeoutMs ?? 5000);
      const response = await raceAbort((this.options.fetch ?? fetch)(this.url, { method: 'POST', redirect: 'error', signal, headers: { ...this.options.headers, 'content-type': 'application/json' }, body: JSON.stringify(payload) }), signal);
      if (!response.ok) throw new Error('Trace export failed');
    } catch { try { this.options.onError?.(new Error('Trace export failed')); } catch {} }
  }
}
