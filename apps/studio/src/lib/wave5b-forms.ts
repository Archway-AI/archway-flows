export type FormFieldType = 'text' | 'email' | 'number' | 'textarea' | 'select' | 'checkbox' | 'date' | 'url';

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
  helpText?: string;
  options: FormFieldOption[];
}

export interface PublicFormMeta {
  title: string;
  description?: string;
  submitLabel: string;
  successMessage: string;
  fields: PublicFormField[];
}

export interface PublicChatMeta {
  title: string;
  welcomeMessage: string;
  placeholder: string;
}

export type FormValues = Record<string, string | boolean>;

export const UNAVAILABLE_MESSAGE = 'This form is unavailable or has expired.';
export const CHAT_UNAVAILABLE_MESSAGE = 'This chat is unavailable or has expired.';
export const FORM_FIELD_TYPES: readonly FormFieldType[] = ['text', 'email', 'number', 'textarea', 'select', 'checkbox', 'date', 'url'];
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

type Row = Record<string, unknown>;
const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown, max = 500): string | undefined => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : undefined);

function normalizeOptions(raw: unknown): FormFieldOption[] {
  if (!Array.isArray(raw)) return [];
  const out: FormFieldOption[] = [];
  for (const entry of raw.slice(0, 200)) {
    if (typeof entry === 'string' && entry) out.push({ value: entry, label: entry });
    else if (isRow(entry) && typeof entry.value === 'string') out.push({ value: entry.value, label: text(entry.label) ?? entry.value });
  }
  return out;
}

export function normalizeFormMeta(raw: unknown): PublicFormMeta | null {
  if (!isRow(raw)) return null;
  const source = isRow(raw.form) ? raw.form : raw;
  if (!Array.isArray(source.fields)) return null;
  const seen = new Set<string>();
  const fields: PublicFormField[] = [];
  for (const entry of source.fields.slice(0, 100)) {
    if (!isRow(entry)) continue;
    const name = text(entry.name, 64);
    if (!name || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    const type = FORM_FIELD_TYPES.includes(entry.type as FormFieldType) ? (entry.type as FormFieldType) : 'text';
    const placeholder = text(entry.placeholder, 200);
    const helpText = text(entry.helpText ?? entry.help_text, 300);
    fields.push({
      name,
      label: text(entry.label, 200) ?? name,
      type,
      required: entry.required === true,
      options: type === 'select' ? normalizeOptions(entry.options) : [],
      ...(placeholder ? { placeholder } : {}),
      ...(helpText ? { helpText } : {}),
    });
  }
  const description = text(source.description, 2000);
  return {
    title: text(source.title, 200) ?? 'Form',
    submitLabel: text(source.submitLabel ?? source.submit_label, 60) ?? 'Submit',
    successMessage: text(source.successMessage ?? source.success_message, 500) ?? 'Thank you. Your response has been received.',
    fields,
    ...(description ? { description } : {}),
  };
}

export function normalizeChatMeta(raw: unknown): PublicChatMeta | null {
  if (!isRow(raw)) return null;
  const source = isRow(raw.chat) ? raw.chat : raw;
  return {
    title: text(source.title, 200) ?? 'Chat',
    welcomeMessage: text(source.welcomeMessage ?? source.welcome_message, 1000) ?? 'Hi! How can I help?',
    placeholder: text(source.placeholder, 120) ?? 'Type your message',
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function initialFormValues(fields: readonly PublicFormField[]): FormValues {
  const values: FormValues = {};
  for (const field of fields) values[field.name] = field.type === 'checkbox' ? false : '';
  return values;
}

export function validateFormValues(fields: readonly PublicFormField[], values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === 'checkbox') {
      if (field.required && raw !== true) errors[field.name] = `${field.label} must be checked`;
      continue;
    }
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value === '') {
      if (field.required) errors[field.name] = `${field.label} is required`;
      continue;
    }
    if (field.type === 'email' && !EMAIL.test(value)) errors[field.name] = 'Enter a valid email address';
    else if (field.type === 'number' && !Number.isFinite(Number(value))) errors[field.name] = 'Enter a valid number';
    else if (field.type === 'url') {
      try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') errors[field.name] = 'Enter a valid http(s) URL';
      } catch {
        errors[field.name] = 'Enter a valid http(s) URL';
      }
    } else if (field.type === 'date') {
      const parsed = new Date(`${value}T00:00:00Z`);
      if (!DATE.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) errors[field.name] = 'Enter a valid date';
    } else if (field.type === 'select' && !field.options.some(option => option.value === value)) {
      errors[field.name] = 'Choose one of the listed options';
    }
  }
  return errors;
}

export function buildSubmission(fields: readonly PublicFormField[], values: FormValues): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === 'checkbox') out[field.name] = raw === true;
    else {
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (value === '') continue;
      out[field.name] = field.type === 'number' ? Number(value) : value;
    }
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

export function ensureCsrfToken(doc: { cookie: string }): string {
  const existing = readCookie(doc.cookie, CSRF_COOKIE);
  if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
  const token = generateToken();
  doc.cookie = `${CSRF_COOKIE}=${token}; Path=/; SameSite=Strict`;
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
  const pattern = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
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
