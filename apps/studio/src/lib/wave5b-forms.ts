export type FormFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'email' | 'select' | 'textarea';

export interface FormFieldOption {
  value: string;
  label: string;
}

export interface PublicFormField {
  name: string;
  label: string;
  type: FormFieldType;
  required: boolean;
  placeholder?: string;
  options: FormFieldOption[];
}

export interface PublicBrand {
  name?: string;
  logoUrl?: string;
}

export interface PublicFormMeta {
  title: string;
  brand?: PublicBrand;
  description?: string;
  submitLabel: string;
  fields: PublicFormField[];
  requiresSignature?: boolean;
}

export interface PublicChatMeta {
  title: string;
  brand?: PublicBrand;
  welcomeMessage: string;
  requiresSignature?: boolean;
}

export type FormValues = Record<string, string | boolean>;

export const UNAVAILABLE_MESSAGE = 'This form is not available';
export const CHAT_UNAVAILABLE_MESSAGE = 'This chat is not available. The link may have expired.';
export const RETRY_MESSAGE = 'This page could not load.';
export const RETRY_DETAIL = 'We could not reach this page just now.';
export const FORM_EXPIRED_MESSAGE = 'This form is no longer available.';
export const CHAT_EXPIRED_MESSAGE = 'This chat is no longer available.';
export const SUCCESS_MESSAGE = 'Thank you. Your response has been received.';
export const CHAT_ACCEPTED_MESSAGE = 'Message received.';
export const FORM_SIGNATURE_REQUIRED_MESSAGE = 'This form cannot be sent from a browser. It requires a signed request.';
export const CHAT_SIGNATURE_REQUIRED_MESSAGE = 'This chat cannot receive messages from a browser. It requires a signed request.';
export const CHAT_PLACEHOLDER = 'Type your message';
export const FORM_FIELD_TYPES: readonly FormFieldType[] = ['string', 'number', 'integer', 'boolean', 'email', 'select', 'textarea'];
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
export const MAX_STRING_LENGTH = 16384;
export const MAX_EMAIL_LENGTH = 254;
export const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,63}$/;
const NUMBER_PATTERN = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER_PATTERN = /^-?\d+$/;

type Row = Record<string, unknown>;
const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown, max = 500): string | undefined => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : undefined);

function normalizeOptions(raw: unknown): FormFieldOption[] {
  if (!Array.isArray(raw)) return [];
  const out: FormFieldOption[] = [];
  for (const entry of raw.slice(0, 200)) if (typeof entry === 'string' && entry) out.push({ value: entry, label: entry });
  return out;
}

export const MAX_LOGO_URL_LENGTH = 2048;

export function safeLogoUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const candidate = raw.trim();
  if (!candidate || candidate.length > MAX_LOGO_URL_LENGTH) return undefined;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function normalizeBrand(raw: unknown): PublicBrand | undefined {
  if (!isRow(raw)) return undefined;
  const name = text(raw.brandName, 80) ?? text(raw.shopName, 80);
  const logoUrl = safeLogoUrl(raw.brandLogoUrl);
  if (!name && !logoUrl) return undefined;
  return { ...(name ? { name } : {}), ...(logoUrl ? { logoUrl } : {}) };
}

export function brandInitial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '';
}

export function isFormFieldType(value: unknown): value is FormFieldType {
  return FORM_FIELD_TYPES.some(type => type === value);
}

export function normalizeFormMeta(raw: unknown): PublicFormMeta | null {
  if (!isRow(raw) || !Array.isArray(raw.fields)) return null;
  const seen = new Set<string>();
  const fields: PublicFormField[] = [];
  for (const entry of raw.fields.slice(0, 100)) {
    if (!isRow(entry)) continue;
    const name = text(entry.name, 64);
    if (!name || !FIELD_NAME_PATTERN.test(name) || seen.has(name) || !isFormFieldType(entry.type)) continue;
    seen.add(name);
    const type = entry.type;
    const placeholder = text(entry.placeholder, 200);
    fields.push({
      name,
      label: text(entry.label, 200) ?? name,
      type,
      required: entry.required === true,
      options: type === 'select' ? normalizeOptions(entry.options) : [],
      ...(placeholder ? { placeholder } : {}),
    });
  }
  const description = text(raw.description, 2000);
  const brand = normalizeBrand(raw);
  return {
    title: text(raw.title, 200) ?? 'Form',
    submitLabel: text(raw.submitLabel, 60) ?? 'Submit',
    fields,
    ...(description ? { description } : {}),
    ...(brand ? { brand } : {}),
    ...(raw.requiresSignature === true ? { requiresSignature: true } : {}),
  };
}

export function normalizeChatMeta(raw: unknown): PublicChatMeta | null {
  if (!isRow(raw)) return null;
  const brand = normalizeBrand(raw);
  return {
    title: text(raw.title, 200) ?? 'Chat',
    welcomeMessage: text(raw.welcomeMessage, 1000) ?? 'Hi! How can I help?',
    ...(brand ? { brand } : {}),
    ...(raw.requiresSignature === true ? { requiresSignature: true } : {}),
  };
}

export function initialFormValues(fields: readonly PublicFormField[]): FormValues {
  const values: FormValues = {};
  for (const field of fields) values[field.name] = field.type === 'boolean' ? false : '';
  return values;
}

export const NUMBER_TOO_LONG_MESSAGE = 'This number is too long. Ask the shop how to send it.';

function canonicalDecimal(raw: string): { neg: boolean; digits: string; exp: number } | null {
  const trimmed = raw.trim();
  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) return null;
  const neg = match[1] === '-';
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const combined = intPart + fracPart;
  let start = 0;
  while (start < combined.length && combined.charCodeAt(start) === 48) start += 1;
  if (start === combined.length) return { neg: false, digits: '0', exp: 0 };
  let end = combined.length;
  while (end > start && combined.charCodeAt(end - 1) === 48) end -= 1;
  const rawExp = match[5] !== undefined ? Number(match[5]) : 0;
  if (!Number.isSafeInteger(rawExp)) return null;
  const stripped = combined.slice(start, end);
  const trailingZeros = combined.length - end;
  return { neg, digits: stripped, exp: rawExp - fracPart.length + trailingZeros };
}

function isNumberTooLong(value: string, parsed: number): boolean {
  if (!Number.isFinite(parsed)) return true;
  const typed = canonicalDecimal(value);
  if (!typed) return true;
  const kept = canonicalDecimal(String(parsed));
  if (!kept) return true;
  return typed.neg !== kept.neg || typed.digits !== kept.digits || typed.exp !== kept.exp;
}

export function validateFormValues(fields: readonly PublicFormField[], values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    if (field.type === 'boolean') {
      if (field.required && values[field.name] !== true) errors[field.name] = `${field.label} is required.`;
      continue;
    }
    const raw = values[field.name];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value === '') {
      if (field.required) errors[field.name] = `${field.label} is required`;
      continue;
    }
    if ((field.type === 'string' || field.type === 'textarea') && value.length > MAX_STRING_LENGTH) errors[field.name] = `Use ${MAX_STRING_LENGTH} characters or fewer`;
    else if (field.type === 'email' && (value.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(value))) errors[field.name] = 'Enter a valid email address';
    else if (field.type === 'number') {
      if (!NUMBER_PATTERN.test(value)) errors[field.name] = 'Enter a valid number';
      else if (isNumberTooLong(value, Number(value))) errors[field.name] = NUMBER_TOO_LONG_MESSAGE;
    }
    else if (field.type === 'integer' && (!INTEGER_PATTERN.test(value) || !Number.isSafeInteger(Number(value)))) errors[field.name] = 'Enter a whole number';
    else if (field.type === 'select' && !field.options.some(option => option.value === value)) errors[field.name] = 'Choose one of the listed options';
  }
  return errors;
}

export function buildSubmission(fields: readonly PublicFormField[], values: FormValues): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === 'boolean') {
      out[field.name] = raw === true;
      continue;
    }
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value === '') continue;
    out[field.name] = field.type === 'number' || field.type === 'integer' ? Number(value) : value;
  }
  return out;
}

export const CSRF_COOKIE = 'archway_public_csrf';

export function generateToken(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function readCookie(cookieString: string, name: string): string | undefined {
  for (const part of cookieString.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}

export const CSRF_TOKEN_PATTERN = /^[a-f0-9]{32}$/;

export function ensureCsrfToken(doc: { cookie: string; location?: { protocol: string } }): string {
  const existing = readCookie(doc.cookie, CSRF_COOKIE);
  if (existing && CSRF_TOKEN_PATTERN.test(existing)) return existing;
  const token = generateToken();
  const secure = doc.location?.protocol === 'https:' ? '; Secure' : '';
  doc.cookie = `${CSRF_COOKIE}=${token}; Path=/; SameSite=Strict${secure}`;
  return token;
}

export function shouldSubmitOnKey(event: { key: string; shiftKey: boolean; isComposing?: boolean }): boolean {
  return event.key === 'Enter' && !event.shiftKey && event.isComposing !== true;
}

export function chatStorageKey(token: string): string {
  return `archway-flows-chat:${token}`;
}

export function readOrCreateSessionId(storage: Pick<Storage, 'getItem' | 'setItem'> | null, token: string): string {
  const key = chatStorageKey(token);
  try {
    const existing = storage?.getItem(key);
    if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
  } catch {
    return generateToken();
  }
  const created = generateToken();
  try {
    storage?.setItem(key, created);
  } catch {
    return created;
  }
  return created;
}

export function extractChatReply(raw: unknown): string | null {
  if (typeof raw === 'string') return raw.trim() ? raw : null;
  if (!isRow(raw)) return null;
  for (const key of ['reply', 'message', 'text', 'markdown', 'output']) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (isRow(value)) {
      const nested = extractChatReply(value);
      if (nested) return nested;
    }
  }
  return null;
}

export type MarkdownInline =
  | { kind: 'text'; value: string }
  | { kind: 'bold'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'link'; value: string; href: string };

export type MarkdownBlock = { kind: 'paragraph'; inline: MarkdownInline[] } | { kind: 'list'; items: MarkdownInline[][] };

export function parseInline(source: string): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  const pattern = /\*\*([^*]{1,500})\*\*|`([^`]{1,500})`|\[([^\[\]]{1,200})\]\((https?:\/\/[^\s()]{1,500})\)/g;
  let last = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    if (match.index > last) out.push({ kind: 'text', value: source.slice(last, match.index) });
    if (match[1] !== undefined) out.push({ kind: 'bold', value: match[1] });
    else if (match[2] !== undefined) out.push({ kind: 'code', value: match[2] });
    else if (match[3] !== undefined && match[4] !== undefined) out.push({ kind: 'link', value: match[3], href: match[4] });
    last = match.index + match[0].length;
  }
  if (last < source.length) out.push({ kind: 'text', value: source.slice(last) });
  return out;
}

export function parseSafeMarkdown(source: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let list: MarkdownInline[][] | null = null;
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', inline: parseInline(paragraph.join('\n')) });
    paragraph = [];
  };
  const flushList = (): void => {
    if (list) blocks.push({ kind: 'list', items: list });
    list = null;
  };
  for (const line of source.slice(0, 20000).split(/\r?\n/)) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      list = list ?? [];
      list.push(parseInline(bullet[1]!));
    } else if (line.trim() === '') {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return blocks;
}

export interface AttemptTracker {
  idFor(content: string): string;
  settle(): void;
}

export function createAttemptTracker(generate: () => string = () => globalThis.crypto.randomUUID()): AttemptTracker {
  let pending: { content: string; id: string } | null = null;
  return {
    idFor(content) {
      if (pending?.content !== content) pending = { content, id: generate() };
      return pending.id;
    },
    settle() {
      pending = null;
    },
  };
}
