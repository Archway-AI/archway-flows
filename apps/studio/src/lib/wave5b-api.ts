import {
  BINDING_AUTH_KINDS,
  sanitizeBindingMessage,
  type BindingAuthKind,
  type BindingDraft,
  type BindingStatus,
  type BindingTestResult,
  type ConnectBinding,
} from './connect-bindings';
import {
  normalizeChatMeta,
  normalizeFormMeta,
  type FormValues,
  type PublicChatMeta,
  type PublicFormMeta,
} from './wave5b-forms';

type Row = Record<string, unknown>;
type Fetcher = typeof fetch;

const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);
const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);

export class Wave5bApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'Wave5bApiError';
  }
}

export function safeErrorMessage(status: number): string {
  if (status === 401 || status === 403) return 'You are not authorized to perform this action.';
  if (status === 404) return 'That item could not be found.';
  if (status === 409) return 'That change conflicts with the current state. Review the change and try again.';
  if (status === 422 || status === 400) return 'The request was not accepted. Check your input and try again.';
  if (status === 408) return 'The request timed out. Please try again.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status === 0) return 'Network error. Check your connection and try again.';
  return 'Something went wrong. Please try again.';
}

const SERVER_BODY_READ_TIMEOUT_MS = 10_000;
const SERVER_SYNC_WAIT_TIMEOUT_MS = 20_000;
const CLIENT_TIMEOUT_HEADROOM_MS = 15_000;
export const DEFAULT_WAVE5B_TIMEOUT_MS =
  SERVER_BODY_READ_TIMEOUT_MS + SERVER_SYNC_WAIT_TIMEOUT_MS + CLIENT_TIMEOUT_HEADROOM_MS;

export interface Wave5bClientOptions {
  basePath?: string;
  publicBasePath?: string;
  fetch?: Fetcher;
  csrfToken?: () => string;
  timeoutMs?: number;
}

export type FormSubmitResult = { duplicate: boolean };
export type ChatSendResult = { reply?: string; duplicate?: boolean };

export type PublicLoad<T> = { status: 'ready'; meta: T } | { status: 'unavailable' } | { status: 'retry' };

export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function failedLoad(error: unknown): { status: 'unavailable' } | { status: 'retry' } {
  return error instanceof Wave5bApiError && isRetryableStatus(error.status) ? { status: 'retry' } : { status: 'unavailable' };
}

const STATUSES: readonly BindingStatus[] = ['connected', 'degraded', 'unreachable', 'unauthorized', 'unknown'];

export function parseTestResult(raw: unknown): BindingTestResult | undefined {
  if (!isRow(raw)) return undefined;
  const status = STATUSES.find(s => s === raw.status);
  if (!status) return undefined;
  const toolCount = num(raw.toolCount);
  const latencyMs = num(raw.latencyMs);
  const message = sanitizeBindingMessage(str(raw.error));
  return {
    status,
    ...(toolCount !== undefined ? { toolCount } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(message ? { message } : {}),
  };
}

export function parseBinding(raw: unknown): ConnectBinding | null {
  if (!isRow(raw)) return null;
  const profileSlug = str(raw.profileSlug);
  const url = str(raw.url);
  const authKind: BindingAuthKind | undefined = BINDING_AUTH_KINDS.find(k => k.id === raw.authKind)?.id;
  if (!profileSlug || !url || !authKind) return null;
  const credentialRef = str(raw.credentialRef);
  const lastTestedAt = str(raw.lastTestedAt);
  const latencyMs = num(raw.latencyMs);
  const lastError = sanitizeBindingMessage(str(raw.lastError));
  const toolCount = num(raw.toolCount);
  return {
    profileSlug,
    displayName: str(raw.displayName) ?? profileSlug,
    url,
    authKind,
    enabled: raw.enabled !== false,
    status: STATUSES.find(s => s === raw.status) ?? 'unknown',
    ...(credentialRef ? { credentialRef } : {}),
    ...(lastTestedAt ? { lastTestedAt } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(lastError ? { lastError } : {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
  };
}

export function createWave5bClient(options: Wave5bClientOptions = {}) {
  const basePath = (options.basePath ?? '/api/flows').replace(/\/+$/, '');
  const publicBase = (options.publicBasePath ?? '/api/public').replace(/\/+$/, '');
  const fetcher: Fetcher = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAVE5B_TIMEOUT_MS;
  const seg = (value: string): string => encodeURIComponent(value);

  async function call(url: string, method: string, body?: unknown, extra?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json', ...(extra ?? {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => reject(new Wave5bApiError(safeErrorMessage(408), 408)),
        { once: true },
      );
    });
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    if (timeoutMs > 0 && (method !== 'GET' || options.timeoutMs !== undefined)) {
      timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
      let response: Response;
      try {
        response = await Promise.race([
          fetcher(url, {
            method,
            headers,
            signal: controller.signal,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          aborted,
        ]);
      } catch (caught) {
        if (caught instanceof Wave5bApiError) throw caught;
        if (controller.signal.aborted) throw new Wave5bApiError(safeErrorMessage(408), 408);
        throw new Wave5bApiError(safeErrorMessage(0), 0);
      }
      if (!response.ok) throw new Wave5bApiError(safeErrorMessage(response.status), response.status);
      const text = await Promise.race([response.text(), aborted]);
      if (!text) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return null;
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (timer !== null) globalThis.clearTimeout(timer);
    }
  }

  const authed = (path: string, method = 'GET', body?: unknown): Promise<unknown> => call(`${basePath}${path}`, method, body);

  return {
    async listBindings(): Promise<ConnectBinding[]> {
      const raw = await authed('/v1/connect/bindings');
      const list = isRow(raw) && Array.isArray(raw.bindings) ? raw.bindings : [];
      return list.flatMap(entry => {
        const binding = parseBinding(entry);
        return binding ? [binding] : [];
      });
    },
    async putBinding(draft: BindingDraft, enabled = true): Promise<ConnectBinding> {
      const credentialRef = draft.credentialRef.trim();
      const body = {
        url: draft.url.trim(),
        authKind: draft.authKind,
        ...(credentialRef ? { credentialRef } : {}),
        displayName: draft.displayName.trim(),
        enabled,
      };
      const raw = await authed(`/v1/connect/bindings/${seg(draft.profileSlug)}`, 'PUT', body);
      const parsed = isRow(raw) ? parseBinding(raw.binding) : null;
      if (!parsed) throw new Wave5bApiError(safeErrorMessage(500), 500);
      return parsed;
    },
    async deleteBinding(profileSlug: string): Promise<void> {
      await authed(`/v1/connect/bindings/${seg(profileSlug)}`, 'DELETE');
    },
    async testBinding(profileSlug: string): Promise<BindingTestResult> {
      const raw = await authed(`/v1/connect/bindings/${seg(profileSlug)}/test`, 'POST', {});
      return parseTestResult(raw) ?? { status: 'unreachable', message: 'Test returned no result.' };
    },
    async loadPublicForm(token: string, signal?: AbortSignal): Promise<PublicLoad<PublicFormMeta>> {
      try {
        const meta = normalizeFormMeta(await call(`${publicBase}/forms/${seg(token)}`, 'GET', undefined, undefined, signal));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch (error) {
        return failedLoad(error);
      }
    },
    async submitPublicForm(token: string, fields: FormValues | Record<string, string | number | boolean>,
      submissionId: string,
    ): Promise<FormSubmitResult> {
      const raw = await call(
        `${publicBase}/forms/${seg(token)}`,
        'POST',
        { fields, submissionId },
        csrfHeaders(options.csrfToken),
      );
      return { duplicate: isRow(raw) && raw.duplicate === true };
    },
    async loadPublicChat(token: string, signal?: AbortSignal): Promise<PublicLoad<PublicChatMeta>> {
      try {
        const meta = normalizeChatMeta(await call(`${publicBase}/chats/${seg(token)}`, 'GET', undefined, undefined, signal));
        return meta ? { status: 'ready', meta } : { status: 'unavailable' };
      } catch (error) {
        return failedLoad(error);
      }
    },
    async sendChatMessage(token: string, sessionId: string, message: string, messageId: string): Promise<ChatSendResult> {
      const raw = await call(
        `${publicBase}/chat/${seg(token)}`,
        'POST',
        { message, messageId, sessionId },
        csrfHeaders(options.csrfToken),
      );
      if (!isRow(raw) || raw.ok !== true) throw new Wave5bApiError(safeErrorMessage(500), 500);
      const reply = typeof raw.reply === 'string' && raw.reply.trim() ? raw.reply : undefined;
      return { ...(reply ? { reply } : {}), ...(raw.duplicate === true ? { duplicate: true } : {}) };
    },
  };
}

function csrfHeaders(csrfToken: (() => string) | undefined): Record<string, string> {
  return csrfToken ? { 'X-CSRF-Token': csrfToken() } : {};
}

export type Wave5bClient = ReturnType<typeof createWave5bClient>;
