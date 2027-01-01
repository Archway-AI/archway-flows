import type { NextRequest } from 'next/server';
import {
  evaluatePlaygroundWorkflow,
  MAX_PLAYGROUND_HTTP_BODY_BYTES,
  type PlaygroundEvaluateRequest,
} from '../../../../lib/playground-engine';
import {
  checkPlaygroundRateLimit,
  getPlaygroundBodyReadTimeoutMs,
  getPlaygroundEvaluationTimeoutMs,
  PlaygroundBodyReadTimeoutError,
  PlaygroundEvaluationTimeoutError,
  resolvePlaygroundRateBucket,
  tryAcquirePlaygroundSlot,
} from '../../../../lib/playground-route-guard';
import type { PlaygroundFormat } from '../../../../lib/playground-samples';
import { PlaygroundWorkerExecutionError } from '../../../../lib/playground-worker-runner';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return Response.json(body, {
    status,
    headers: extraHeaders ? { ...SECURITY_HEADERS, ...extraHeaders } : SECURITY_HEADERS,
  });
}

type BoundedBodyReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'too_large' | 'timeout' };

async function readBoundedRequestText(
  request: NextRequest,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedBodyReadResult> {
  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null) {
    const parsedLength = Number(rawContentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  if (!request.body) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        request.text().then(text => ({ kind: 'text' as const, text })),
        new Promise<{ readonly kind: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        }),
      ]);
      if (outcome.kind === 'timeout') {
        return { ok: false, reason: 'timeout' };
      }
      if (Buffer.byteLength(outcome.text, 'utf8') > maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, text: outcome.text };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let triggerTimeout: (() => void) | undefined;
  const timeoutPromise = new Promise<'timeout'>(resolve => {
    triggerTimeout = () => resolve('timeout');
  });
  const timer = setTimeout(() => {
    timedOut = true;
    triggerTimeout?.();
    void reader.cancel().catch(() => {});
  }, timeoutMs);

  try {
    while (true) {
      const next = await Promise.race([reader.read(), timeoutPromise]);
      if (next === 'timeout' || timedOut) {
        void reader.cancel().catch(() => {});
        return { ok: false, reason: 'timeout' };
      }
      const { done, value } = next;
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // Stream may already be cancelled/closed during timeout teardown.
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(combined) };
}

export async function POST(request: NextRequest): Promise<Response> {
  const bucketKey = resolvePlaygroundRateBucket(request.headers);
  const rate = checkPlaygroundRateLimit(bucketKey);
  if (!rate.allowed) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'RATE_LIMITED',
        error: 'Playground evaluation rate limit exceeded. Retry in a moment.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      429,
      { 'Retry-After': String(rate.retryAfterSec) },
    );
  }

  // Read, bound, and validate the HTTP request body BEFORE acquiring an evaluation concurrency slot
  // so slow or oversized HTTP clients cannot occupy worker evaluation capacity.
  const bodyReadTimeoutMs = getPlaygroundBodyReadTimeoutMs();
  const bodyResult = await readBoundedRequestText(
    request,
    MAX_PLAYGROUND_HTTP_BODY_BYTES,
    bodyReadTimeoutMs,
  );
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'timeout') {
      const timeoutError = new PlaygroundBodyReadTimeoutError(bodyReadTimeoutMs);
      return jsonResponse(
        {
          ok: false,
          errorCode: 'REQUEST_TIMEOUT',
          error: timeoutError.message,
          executedExternalWrites: 0,
          liveProviderVerified: false,
          secretFindings: [],
        },
        408,
      );
    }
    return jsonResponse(
      {
        ok: false,
        errorCode: 'PAYLOAD_TOO_LARGE',
        error: 'Request payload exceeds the 512 KiB decoded source / 128 KiB trigger playground limit.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      413,
    );
  }

  const rawBody = bodyResult.text;
  if (!rawBody.trim()) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Request body must be a JSON object with a workflow source.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Request body is not valid JSON.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Request body must be a JSON object.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }

  const record = parsed as Record<string, unknown>;
  const format = record.format;
  if (format !== undefined && format !== 'auto' && format !== 'shopify_flow' && format !== 'n8n') {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_FORMAT',
        error: 'Format must be "auto", "shopify_flow", or "n8n".',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }
  if (record.source !== undefined && typeof record.source !== 'string') {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Field "source" must be a string.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }
  if (record.sourceBase64 !== undefined && typeof record.sourceBase64 !== 'string') {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Field "sourceBase64" must be a base64 string.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }
  if (record.triggerInputJson !== undefined && typeof record.triggerInputJson !== 'string') {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Field "triggerInputJson" must be a string.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }
  if (
    record.pinData !== undefined &&
    (record.pinData === null || typeof record.pinData !== 'object' || Array.isArray(record.pinData))
  ) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Field "pinData" must be a JSON object.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }
  if (record.ignorePins !== undefined && typeof record.ignorePins !== 'boolean') {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        error: 'Field "ignorePins" must be a boolean.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      400,
    );
  }

  const evalReq: PlaygroundEvaluateRequest = {
    ...(format !== undefined ? { format: format as PlaygroundFormat } : {}),
    ...(typeof record.source === 'string' ? { source: record.source } : {}),
    ...(typeof record.sourceBase64 === 'string' ? { sourceBase64: record.sourceBase64 } : {}),
    ...(typeof record.triggerInputJson === 'string' ? { triggerInputJson: record.triggerInputJson } : {}),
    ...(record.pinData && typeof record.pinData === 'object' && !Array.isArray(record.pinData)
      ? { pinData: record.pinData as Record<string, unknown> }
      : {}),
    ...(typeof record.ignorePins === 'boolean' ? { ignorePins: record.ignorePins } : {}),
  };

  // Acquire an evaluation concurrency slot strictly for the isolated worker evaluation phase.
  const releaseSlot = tryAcquirePlaygroundSlot();
  if (!releaseSlot) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'SERVICE_BUSY',
        error: 'Playground evaluator is currently at capacity. Retry in a few seconds.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      503,
      { 'Retry-After': '2' },
    );
  }

  try {
    const outcome = await evaluatePlaygroundWorkflow(evalReq, {
      timeoutMs: getPlaygroundEvaluationTimeoutMs(),
    });
    return jsonResponse(outcome.body, outcome.httpStatus);
  } catch (error) {
    if (error instanceof PlaygroundEvaluationTimeoutError) {
      return jsonResponse(
        {
          ok: false,
          errorCode: 'EVALUATION_TIMEOUT',
          error: error.message,
          executedExternalWrites: 0,
          liveProviderVerified: false,
          secretFindings: [],
        },
        504,
      );
    }
    if (error instanceof PlaygroundWorkerExecutionError) {
      return jsonResponse(
        {
          ok: false,
          errorCode: error.resourceLimitExceeded ? 'PAYLOAD_TOO_LARGE' : 'EVALUATION_FAILED',
          error: error.message,
          executedExternalWrites: 0,
          liveProviderVerified: false,
          secretFindings: [],
        },
        error.resourceLimitExceeded ? 413 : 500,
      );
    }
    throw error;
  } finally {
    // evaluatePlaygroundWorkflow awaits worker.terminate() settlement before settling,
    // so releasing the slot here always matches live CPU worker capacity.
    releaseSlot();
  }
}
