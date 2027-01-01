import type { NextRequest } from 'next/server';
import {
  evaluatePlaygroundWorkflow,
  MAX_PLAYGROUND_PAYLOAD_BYTES,
  type PlaygroundEvaluateRequest,
} from '../../../../lib/playground-engine';
import type { PlaygroundFormat } from '../../../../lib/playground-samples';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Allow small JSON envelope overhead (format, ignorePins, triggerInputJson escaping) while enforcing the 512 KiB source/payload cap strictly.
const MAX_HTTP_BODY_BYTES = MAX_PLAYGROUND_PAYLOAD_BYTES + 16 * 1024;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: SECURITY_HEADERS,
  });
}

async function readBoundedRequestText(request: NextRequest, maxBytes: number): Promise<string | null> {
  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null) {
    const parsedLength = Number(rawContentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return null;
    }
  }

  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return text;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(combined);
}

export async function POST(request: NextRequest): Promise<Response> {
  const rawBody = await readBoundedRequestText(request, MAX_HTTP_BODY_BYTES);
  if (rawBody === null) {
    return jsonResponse(
      {
        ok: false,
        errorCode: 'PAYLOAD_TOO_LARGE',
        error: 'Request payload exceeds the 512 KiB playground limit.',
        executedExternalWrites: 0,
        liveProviderVerified: false,
        secretFindings: [],
      },
      413,
    );
  }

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

  const outcome = await evaluatePlaygroundWorkflow(evalReq);
  return jsonResponse(outcome.body, outcome.httpStatus);
}
