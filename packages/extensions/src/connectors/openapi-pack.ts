import { scanRawSecrets, sha256Hex } from '@archwayai/flows-config';
import { isObject, matchesJsonSchema, validateJsonSchema, type JsonSchema } from '../json-schema.js';
import { canonicalizeConnectJson, computeToolDigest, type PinnedConnectToolDescriptor, type ToolAnnotations } from '../mcp-bridge.js';
import type { ConnectorAuthKind, CuratedConnectorPackEntry, CuratedConnectorTool } from './top25.js';

export const OPENAPI_PACK_SCHEMA = 'archway.connect.openapi-pack.v1';
export const OPENAPI_PACK_DIGEST_ALGORITHM = 'archway-openapi-pack/v1';
export const OPENAPI_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const OPENAPI_MAX_OPERATIONS = 200;
export const OPENAPI_MAX_REF_DEPTH = 12;
export const MAX_EXPANDED_PACK_NODES = 60_000;
export const OPENAPI_AUTH_KINDS: readonly ConnectorAuthKind[] = ['oauth2', 'api_key', 'connection_string', 'signed_webhook'];

export type OpenApiAuthKind = ConnectorAuthKind;

export type OpenApiHttpMethod = 'GET' | 'PUT' | 'POST' | 'DELETE' | 'OPTIONS' | 'HEAD' | 'PATCH';

export interface OpenApiPackOptions {
  readonly prefix?: string;
  readonly slug?: string;
  readonly authKind?: OpenApiAuthKind;
  readonly maxTools?: number;
}

export type OpenApiAuthMode = 'none' | 'optional' | 'required';

export type OpenApiParameterLocation = 'path' | 'query' | 'header';

export type OpenApiParameterStyle = 'simple' | 'label' | 'matrix' | 'form' | 'spaceDelimited' | 'pipeDelimited' | 'deepObject';

export interface OpenApiParameterBinding {
  readonly name: string;
  readonly in: OpenApiParameterLocation;
  readonly style?: OpenApiParameterStyle;
  readonly explode?: boolean;
  readonly allowReserved?: true;
  readonly contentType?: string;
}

export interface OpenApiAuthSchemeBinding {
  readonly scheme: string;
  readonly type: 'apiKey' | 'http' | 'oauth2' | 'openIdConnect';
  readonly in?: 'header' | 'query';
  readonly name?: string;
  readonly httpScheme?: string;
  readonly scopes?: readonly string[];
}

export type OpenApiResponseWrap = 'none' | 'data' | 'status';

export interface OpenApiHttpBinding {
  readonly method: OpenApiHttpMethod;
  readonly path: string;
  readonly pathParams: readonly string[];
  readonly queryParams: readonly string[];
  readonly headerParams: readonly string[];
  readonly parameters: readonly OpenApiParameterBinding[];
  readonly body: 'json' | 'none';
  readonly requestContentType?: string;
  readonly responseContentType?: string;
  readonly responseContentTypes?: readonly string[];
  readonly responseWrap?: Exclude<OpenApiResponseWrap, 'none'>;
  readonly responseWraps?: Readonly<Record<string, OpenApiResponseWrap>>;
  readonly auth?: OpenApiAuthMode;
  readonly authSchemes?: readonly OpenApiAuthSchemeBinding[];
  readonly baseUrl?: string;
}

export interface OpenApiConnectorTool extends CuratedConnectorTool {
  readonly operationId?: string;
  readonly http: OpenApiHttpBinding;
}

export interface OpenApiSkippedOperation {
  readonly method: string;
  readonly path: string;
  readonly operationId?: string;
  readonly reason: string;
}

export interface OpenApiGenerationReport {
  readonly specVersion: string;
  readonly title: string;
  readonly baseUrl?: string;
  readonly authKind: ConnectorAuthKind;
  readonly totalOperations: number;
  readonly generatedTools: number;
  readonly skippedOperations: readonly OpenApiSkippedOperation[];
  readonly warnings: readonly string[];
  readonly packDigest: string;
}

export interface OpenApiConnectorPack extends CuratedConnectorPackEntry {
  readonly schema: typeof OPENAPI_PACK_SCHEMA;
  readonly specVersion: string;
  readonly baseUrl?: string;
  readonly tools: readonly OpenApiConnectorTool[];
  readonly packDigest: string;
}

export interface OpenApiPackResult {
  readonly pack: OpenApiConnectorPack;
  readonly report: OpenApiGenerationReport;
}

export class OpenApiPackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenApiPackError';
  }
}

class SkipOperation extends Error {}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const YAML_MAX_DEPTH = 64;
const YAML_MAX_NODES = 200_000;
const YAML_MAX_FLOW_LENGTH = 65_536;
const SAFE_KEYS_MAX_DEPTH = 128;
const SAFE_KEYS_MAX_NODES = 500_000;
const DEFAULT_MAX_LENGTH = 4096;
const PATTERN_MAX_MATCH_LENGTH = 4096;
const DEFAULT_MAX_ITEMS = 1000;
const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_TOOL_NAME_LENGTH = 64;
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const TYPE_ORDER = ['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'] as const;
const KEPT_FORMATS = new Set(['date-time', 'uuid', 'uri']);
const RAW_AUTH_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key']);
const CREDENTIAL_HEADER_SUFFIX = /(?:^|-)(?:api-?key|auth-?token|access-?token|bearer-?token|session-?token|secret-?key|client-?secret|private-?key|api-?secret|password|secret)$/;
const HIGH_RISK_HINT = /refund|delete|charge|cancel|revoke|payout|transfer/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
const PREFIX_RE = /^[a-z][a-z0-9_]{0,31}$/;
const REF_ANNOTATION_KEYS = new Set(['description', 'title', 'summary', 'readOnly', 'writeOnly', 'deprecated', 'example', 'examples', 'nullable', 'externalDocs', 'xml']);
const BOUND_PAIRS = [['minLength', 'maxLength'], ['minimum', 'maximum'], ['minItems', 'maxItems']] as const;
const STRING_KEYWORDS = ['minLength', 'maxLength', 'pattern', 'format'] as const;
const NUMBER_KEYWORDS = ['minimum', 'maximum'] as const;
const ARRAY_KEYWORDS = ['items', 'minItems', 'maxItems'] as const;
const OBJECT_KEYWORDS = ['properties', 'required', 'additionalProperties'] as const;
const UNTYPED_SCALAR_TYPES = ['string', 'number', 'boolean', 'null'] as const;
const STRUCTURAL_KEYWORDS = ['properties', 'additionalProperties', 'required', 'items', 'enum', 'const', '$ref', 'allOf', 'oneOf', 'anyOf', 'not'] as const;
const UNSUPPORTED_VALIDATION_KEYWORDS = [
  'multipleOf', 'uniqueItems', 'minProperties', 'maxProperties', 'propertyNames', 'patternProperties', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'contains', 'minContains', 'maxContains', 'prefixItems', 'unevaluatedProperties', 'unevaluatedItems', 'if', 'then', 'else', 'contentEncoding', 'contentMediaType', 'contentSchema',
] as const;
const PARAMETER_STYLES: Record<OpenApiParameterLocation, readonly OpenApiParameterStyle[]> = {
  path: ['simple', 'label', 'matrix'],
  query: ['form', 'spaceDelimited', 'pipeDelimited', 'deepObject'],
  header: ['simple'],
};
const DEFAULT_PARAMETER_STYLE: Record<OpenApiParameterLocation, OpenApiParameterStyle> = { path: 'simple', query: 'form', header: 'simple' };
const DEFAULT_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, status: { type: 'integer' } },
  required: ['ok', 'status'],
  additionalProperties: false,
};

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const clip = (value: string, limit: number): string => Array.from(value).slice(0, limit).join('');
const byteLength = (value: string): number => new TextEncoder().encode(value).length;

function jsonErrorLocation(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const lineColumn = /line (\d+) column (\d+)/i.exec(message);
  if (lineColumn) return ` at line ${lineColumn[1]} column ${lineColumn[2]}`;
  const position = /position (\d+)/i.exec(message);
  return position ? ` at position ${position[1]}` : '';
}

function assertSafeKeys(value: unknown): void {
  const stack: { value: unknown; path: string; depth: number }[] = [{ value, path: '$', depth: 0 }];
  let count = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (++count > SAFE_KEYS_MAX_NODES) throw new OpenApiPackError('OpenAPI document exceeds structural node limit');
    if (current.depth > SAFE_KEYS_MAX_DEPTH) throw new OpenApiPackError('OpenAPI document exceeds structural depth limit');
    if (Array.isArray(current.value)) {
      current.value.forEach((child, index) => stack.push({ value: child, path: `${current.path}[${index}]`, depth: current.depth + 1 }));
    } else if (current.value !== null && typeof current.value === 'object') {
      if (!isObject(current.value)) throw new OpenApiPackError(`OpenAPI document contains a non-plain object at ${current.path}`);
      for (const key of Object.keys(current.value)) {
        if (FORBIDDEN_KEYS.has(key)) throw new OpenApiPackError(`Forbidden property name "${key}" at ${current.path}`);
        stack.push({ value: current.value[key], path: `${current.path}.${key}`, depth: current.depth + 1 });
      }
    }
  }
}

interface YamlLine {
  readonly indent: number;
  readonly text: string;
  readonly number: number;
}

const isSequenceItem = (text: string): boolean => text === '-' || text.startsWith('- ');
const isDocumentMarker = (line: YamlLine): boolean => line.indent === 0 && (line.text === '---' || line.text === '...' || line.text.startsWith('--- '));

function stripYamlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === '"') {
      if (c === '\\') i++;
      else if (c === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (c === "'") {
        if (line[i + 1] === "'") i++;
        else quote = undefined;
      }
      continue;
    }
    const prev = i === 0 ? ' ' : line[i - 1]!;
    if ((c === '"' || c === "'") && ' \t[{,'.includes(prev)) quote = c;
    else if (c === '#' && (prev === ' ' || prev === '\t')) return line.slice(0, i);
  }
  return line;
}

function quotedEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (quote === '"' && c === '\\') { i++; continue; }
    if (c === quote) {
      if (quote === "'" && text[i + 1] === "'") { i++; continue; }
      return i;
    }
  }
  return -1;
}

function splitMappingEntry(text: string): { key: string; value: string } | undefined {
  if (text[0] === '"' || text[0] === "'") {
    const end = quotedEnd(text, 0);
    if (end < 0) return undefined;
    const match = /^ *:(?: +(.*))?$/.exec(text.slice(end + 1));
    return match ? { key: text.slice(0, end + 1), value: (match[1] ?? '').trim() } : undefined;
  }
  if (text[0] === '[' || text[0] === '{') return undefined;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ':' && (i === text.length - 1 || text[i + 1] === ' ')) return { key: text.slice(0, i).trimEnd(), value: text.slice(i + 1).trim() };
  }
  return undefined;
}

function resolvePlainScalar(text: string): unknown {
  if (text === '' || text === '~' || /^(?:null|Null|NULL)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?(?:0|[1-9]\d*)$/.test(text)) return Number(text);
  if (/^[-+]?(?:(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?|\d+[eE][-+]?\d+)$/.test(text)) {
    const value = Number(text);
    if (Number.isFinite(value)) return value;
  }
  return text;
}

const YAML_ESCAPES: Record<string, string> = {
  '0': '\0', a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085', _: ' ', L: ' ', P: ' ',
};

class StrictYamlParser {
  private readonly lines: string[];
  private pos = 0;
  private nodes = 0;

  constructor(text: string) {
    this.lines = text.split(/\r\n|\n|\r/);
  }

  parseDocument(): unknown {
    let first = this.peek();
    if (first && first.indent === 0 && first.text.startsWith('%')) throw this.error('directives are not supported', first.number);
    if (first && first.indent === 0 && first.text === '---') {
      this.pos++;
      first = this.peek();
    }
    if (!first) throw this.error('document is empty', 1);
    if (first.indent !== 0) throw this.error('document root must not be indented', first.number);
    if (isDocumentMarker(first)) throw this.error('unexpected document marker', first.number);
    const value = this.parseBlock(0);
    const end = this.peek();
    if (end && end.indent === 0 && end.text === '...') this.pos++;
    const extra = this.peek();
    if (extra) throw this.error(isDocumentMarker(extra) ? 'multiple documents are not supported' : 'unexpected content', extra.number);
    return value;
  }

  private error(message: string, line: number): OpenApiPackError {
    return new OpenApiPackError(`Invalid YAML at line ${line}: ${message}`);
  }

  private count(line: number): void {
    if (++this.nodes > YAML_MAX_NODES) throw this.error('document exceeds node limit', line);
  }

  private peek(): YamlLine | undefined {
    while (this.pos < this.lines.length) {
      const content = stripYamlComment(this.lines[this.pos]!).trimEnd();
      if (!content.trim()) { this.pos++; continue; }
      const lead = /^[ \t]*/.exec(content)![0];
      if (lead.includes('\t')) throw this.error('tabs are not allowed for indentation', this.pos + 1);
      return { indent: lead.length, text: content.slice(lead.length), number: this.pos + 1 };
    }
    return undefined;
  }

  private parseBlock(depth: number): unknown {
    const line = this.peek()!;
    if (depth > YAML_MAX_DEPTH) throw this.error('nesting exceeds depth limit', line.number);
    return isSequenceItem(line.text) ? this.parseSequence(line.indent, depth) : this.parseMapping(line.indent, depth);
  }

  private parseSequence(indent: number, depth: number): unknown[] {
    const out: unknown[] = [];
    for (let line = this.peek(); line && line.indent >= indent && !isDocumentMarker(line); line = this.peek()) {
      if (line.indent > indent) throw this.error('unexpected indentation', line.number);
      if (!isSequenceItem(line.text)) break;
      this.count(line.number);
      const after = line.text.slice(1);
      const rest = after.trimStart();
      const childIndent = line.indent + 1 + after.length - rest.length;
      if (!rest) {
        this.pos++;
        const next = this.peek();
        out.push(next && next.indent > indent && !isDocumentMarker(next) ? this.parseBlock(depth + 1) : null);
      } else if (isSequenceItem(rest) || splitMappingEntry(rest) !== undefined) {
        this.lines[this.pos] = ' '.repeat(childIndent) + rest;
        out.push(this.parseBlock(depth + 1));
      } else {
        this.pos++;
        out.push(this.parseInline(rest, line, depth + 1, indent));
      }
    }
    return out;
  }

  private parseMapping(indent: number, depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (let line = this.peek(); line && line.indent >= indent && !isDocumentMarker(line); line = this.peek()) {
      if (line.indent > indent) throw this.error('unexpected indentation', line.number);
      if (isSequenceItem(line.text)) throw this.error('unexpected sequence item inside a mapping', line.number);
      const entry = splitMappingEntry(line.text);
      const key = this.parseKey(entry ? entry.key : line.text, line.number);
      if (!entry) throw this.error('expected a "key: value" mapping entry', line.number);
      if (Object.hasOwn(out, key)) throw this.error(`duplicate key "${key}"`, line.number);
      this.count(line.number);
      this.pos++;
      let value: unknown = null;
      if (entry.value === '') {
        const next = this.peek();
        if (next && !isDocumentMarker(next) && (next.indent > indent || (next.indent === indent && isSequenceItem(next.text)))) value = this.parseBlock(depth + 1);
      } else {
        value = this.parseInline(entry.value, line, depth + 1, indent);
      }
      out[key] = value;
    }
    return out;
  }

  private parseKey(raw: string, line: number): string {
    if (!raw) throw this.error('empty mapping key', line);
    const c = raw[0]!;
    if (c === '"' || c === "'") return this.checkKey(this.unquote(raw, line), line);
    if (c === '?') throw this.error('complex mapping keys are not supported', line);
    if (c === '&' || c === '*') throw this.error('anchors and aliases are not supported', line);
    if (c === '!') throw this.error('tags are not supported', line);
    if (c === '@' || c === '`') throw this.error(`reserved indicator "${c}"`, line);
    if (raw === '<<') throw this.error('merge keys are not supported', line);
    return this.checkKey(raw, line);
  }

  private checkKey(key: string, line: number): string {
    if (FORBIDDEN_KEYS.has(key)) throw this.error(`forbidden key "${key}"`, line);
    return key;
  }

  private parseInline(text: string, line: YamlLine, depth: number, parentIndent: number): unknown {
    if (depth > YAML_MAX_DEPTH) throw this.error('nesting exceeds depth limit', line.number);
    this.count(line.number);
    const c = text[0]!;
    if (c === '&' || c === '*') throw this.error('anchors and aliases are not supported', line.number);
    if (c === '!') throw this.error('tags are not supported', line.number);
    if (c === '@' || c === '`') throw this.error(`reserved indicator "${c}"`, line.number);
    if (c === '|' || c === '>') return this.parseBlockScalar(text, line, parentIndent);
    if (c === '[' || c === '{') return this.parseFlow(text, line, depth);
    if (c === '"' || c === "'") {
      const end = quotedEnd(text, 0);
      if (end < 0) throw this.error('unterminated quoted scalar (multi-line quoted scalars are not supported)', line.number);
      if (end !== text.length - 1) throw this.error('unexpected content after quoted scalar', line.number);
      return this.unquote(text, line.number);
    }
    if (isSequenceItem(text)) throw this.error('sequence entries are not allowed here', line.number);
    if (/:(?: |$)/.test(text)) throw this.error('unexpected ":" in plain scalar; quote the value', line.number);
    return resolvePlainScalar(text);
  }

  private unquote(token: string, line: number): string {
    const body = token.slice(1, -1);
    if (token[0] === "'") return body.replace(/''/g, "'");
    let out = '';
    for (let i = 0; i < body.length; i++) {
      const c = body[i]!;
      if (c !== '\\') { out += c; continue; }
      const escape = body[++i];
      if (escape === undefined) throw this.error('dangling escape in double-quoted scalar', line);
      const size = escape === 'x' ? 2 : escape === 'u' ? 4 : escape === 'U' ? 8 : 0;
      if (size) {
        const hex = body.slice(i + 1, i + 1 + size);
        const code = /^[0-9a-fA-F]+$/.test(hex) && hex.length === size ? parseInt(hex, 16) : -1;
        if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw this.error(`invalid \\${escape} escape`, line);
        out += String.fromCodePoint(code);
        i += size;
        continue;
      }
      const mapped = YAML_ESCAPES[escape];
      if (mapped === undefined) throw this.error(`invalid escape "\\${escape}"`, line);
      out += mapped;
    }
    return out;
  }

  private parseBlockScalar(header: string, line: YamlLine, parentIndent: number): string {
    const match = /^([|>])([+-]?)$/.exec(header);
    if (!match) throw this.error('unsupported block scalar header (indentation indicators are not supported)', line.number);
    const collected: string[] = [];
    let contentIndent = -1;
    while (this.pos < this.lines.length) {
      const raw = this.lines[this.pos]!;
      if (!raw.trim()) { collected.push(''); this.pos++; continue; }
      const lead = /^ */.exec(raw)![0].length;
      if (contentIndent < 0) {
        if (lead <= parentIndent) break;
        contentIndent = lead;
      }
      if (lead < contentIndent) break;
      collected.push(raw.slice(contentIndent));
      this.pos++;
    }
    let trailing = 0;
    while (collected.length && collected[collected.length - 1] === '') { collected.pop(); trailing++; }
    let text = '';
    if (match[1] === '|') text = collected.join('\n');
    else {
      collected.forEach((current, index) => {
        if (index === 0) { text = current; return; }
        const previous = collected[index - 1]!;
        if (current === '') text += '\n';
        else if (previous === '') text += current;
        else if (current.startsWith(' ') || previous.startsWith(' ')) text += `\n${current}`;
        else text += ` ${current}`;
      });
    }
    if (match[2] === '-' || !collected.length) return match[2] === '+' ? '\n'.repeat(trailing) : text;
    return match[2] === '+' ? `${text}\n${'\n'.repeat(trailing)}` : `${text}\n`;
  }

  private parseFlow(text: string, line: YamlLine, depth: number): unknown {
    let source = text;
    const balance = { scanned: 0, level: 0, quote: '' };
    while (!this.flowBalanced(source, balance)) {
      if (this.pos >= this.lines.length) throw this.error('unterminated flow collection', line.number);
      const next = stripYamlComment(this.lines[this.pos]!).trim();
      this.pos++;
      if (next) source += ` ${next}`;
      if (source.length > YAML_MAX_FLOW_LENGTH) throw this.error('flow collection exceeds size limit', line.number);
    }
    let i = 0;
    const fail = (message: string): never => { throw this.error(message, line.number); };
    const ws = (): void => { while (source[i] === ' ' || source[i] === '\t') i++; };
    const indicator = (c: string): void => {
      if (c === '&' || c === '*') fail('anchors and aliases are not supported');
      if (c === '!') fail('tags are not supported');
      if (c === '@' || c === '`') fail(`reserved indicator "${c}"`);
    };
    const quoted = (): string => {
      const end = quotedEnd(source, i);
      if (end < 0) fail('unterminated quoted scalar');
      const token = source.slice(i, end + 1);
      i = end + 1;
      return this.unquote(token, line.number);
    };
    const plain = (stopAtColon: boolean): string => {
      const start = i;
      while (i < source.length && !',[]{}'.includes(source[i]!) && !(source[i] === ':' && (stopAtColon || i + 1 >= source.length || ' ,[]{}'.includes(source[i + 1]!)))) i++;
      return source.slice(start, i).trim();
    };
    const value = (level: number): unknown => {
      if (level > YAML_MAX_DEPTH) fail('nesting exceeds depth limit');
      this.count(line.number);
      ws();
      const c = source[i];
      if (c === undefined || c === ',' || c === ']' || c === '}') return fail('missing value in flow collection');
      if (c === '[') {
        i++;
        const out: unknown[] = [];
        ws();
        if (source[i] === ']') { i++; return out; }
        for (;;) {
          out.push(value(level + 1));
          ws();
          if (source[i] === ',') { i++; continue; }
          if (source[i] === ']') { i++; return out; }
          return fail('expected "," or "]" in flow sequence');
        }
      }
      if (c === '{') {
        i++;
        const out: Record<string, unknown> = {};
        ws();
        if (source[i] === '}') { i++; return out; }
        for (;;) {
          ws();
          const k = source[i];
          if (k === undefined) return fail('unterminated flow mapping');
          indicator(k);
          if (k === '?') fail('complex mapping keys are not supported');
          const key = k === '"' || k === "'" ? quoted() : plain(true);
          if (!key) fail('empty mapping key');
          if (key === '<<') fail('merge keys are not supported');
          this.checkKey(key, line.number);
          if (Object.hasOwn(out, key)) fail(`duplicate key "${key}"`);
          ws();
          if (source[i] !== ':') fail('expected ":" in flow mapping');
          i++;
          ws();
          out[key] = source[i] === ',' || source[i] === '}' ? null : value(level + 1);
          ws();
          if (source[i] === ',') { i++; continue; }
          if (source[i] === '}') { i++; return out; }
          return fail('expected "," or "}" in flow mapping');
        }
      }
      if (c === '"' || c === "'") return quoted();
      indicator(c);
      const token = plain(false);
      if (!token) fail('invalid flow scalar');
      return resolvePlainScalar(token);
    };
    const result = value(depth);
    ws();
    if (i !== source.length) fail('unexpected content after flow collection');
    return result;
  }

  private flowBalanced(source: string, state: { scanned: number; level: number; quote: string }): boolean {
    let i = state.scanned;
    for (; i < source.length; i++) {
      const c = source[i]!;
      if (state.quote === '"') {
        if (c === '\\') i++;
        else if (c === '"') state.quote = '';
      } else if (state.quote === "'") {
        if (c === "'") {
          if (source[i + 1] === "'") i++;
          else state.quote = '';
        }
      } else if (c === '"' || c === "'") state.quote = c;
      else if (c === '[' || c === '{') state.level++;
      else if (c === ']' || c === '}') state.level--;
    }
    state.scanned = i;
    return !state.quote && state.level <= 0;
  }
}

export function parseOpenApiDocument(rawText: string): unknown {
  if (typeof rawText !== 'string') throw new OpenApiPackError('OpenAPI document must be text');
  if (byteLength(rawText) > OPENAPI_MAX_INPUT_BYTES) throw new OpenApiPackError(`OpenAPI document exceeds ${OPENAPI_MAX_INPUT_BYTES} bytes`);
  const text = rawText.startsWith('﻿') ? rawText.slice(1) : rawText;
  if (!text.trim()) throw new OpenApiPackError('OpenAPI document is empty');
  let value: unknown;
  if (/^\s*[{[]/.test(text)) {
    try {
      value = JSON.parse(text) as unknown;
    } catch (error) {
      throw new OpenApiPackError(`Invalid JSON${jsonErrorLocation(error)}`);
    }
  } else {
    value = new StrictYamlParser(text).parseDocument();
  }
  assertSafeKeys(value);
  return value;
}

type SchemaMode = 'input' | 'output';

interface GenerationContext {
  readonly doc: Record<string, unknown>;
  readonly warnings: string[];
  readonly baseUrl?: string;
  readonly expanded: { nodes: number };
  readonly securitySchemes: Readonly<Record<string, Record<string, unknown>>>;
  readonly declaresSecurity: boolean;
}

function nodeBudgetError(nodes: number): OpenApiPackError {
  return new OpenApiPackError(`Expanded OpenAPI pack exceeds maximum node budget of ${MAX_EXPANDED_PACK_NODES} JSON nodes (reached ${nodes}); reduce $ref fan-out or schema size, lower --max-tools, or split the spec into smaller packs`);
}

function spendNodes(gen: GenerationContext, nodes: number): void {
  gen.expanded.nodes += nodes;
  if (gen.expanded.nodes > MAX_EXPANDED_PACK_NODES) throw nodeBudgetError(gen.expanded.nodes);
}

function countJsonNodes(value: unknown): number {
  const stack: unknown[] = [value];
  let count = 0;
  while (stack.length) {
    const current = stack.pop();
    count++;
    if (Array.isArray(current)) stack.push(...current);
    else if (isObject(current)) stack.push(...Object.values(current));
  }
  return count;
}

interface SchemaContext {
  readonly gen: GenerationContext;
  readonly mode: SchemaMode;
}

interface SchemaMeta {
  readonly omitted: ReadonlySet<string>;
  readonly additionalPropertiesSchema?: JsonSchema;
  readonly additionalPropertiesError?: string;
}

const EMPTY_META: SchemaMeta = { omitted: new Set() };
const SCHEMA_META = new WeakMap<JsonSchema, SchemaMeta>();

function getMeta(schema: JsonSchema): SchemaMeta {
  return SCHEMA_META.get(schema) ?? EMPTY_META;
}

function withMeta(schema: JsonSchema, meta: SchemaMeta): JsonSchema {
  if (meta.omitted.size || meta.additionalPropertiesSchema || meta.additionalPropertiesError !== undefined) SCHEMA_META.set(schema, meta);
  else SCHEMA_META.delete(schema);
  return schema;
}

function warn(gen: GenerationContext, message: string): void {
  if (!gen.warnings.includes(message)) gen.warnings.push(message);
}

function resolvePointer(doc: Record<string, unknown>, ref: string): unknown {
  let current: unknown = doc;
  for (const rawSegment of ref.slice(2).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      throw new SkipOperation(`Malformed $ref ${ref}`);
    }
    if (FORBIDDEN_KEYS.has(segment) || !isObject(current) || !Object.hasOwn(current, segment)) throw new SkipOperation(`Unresolved $ref ${ref}`);
    current = current[segment];
  }
  return current;
}

function resolveComponent(value: unknown, gen: Pick<GenerationContext, 'doc'>, prefix: string): unknown {
  const seen: string[] = [];
  let current = value;
  while (isObject(current) && typeof current.$ref === 'string') {
    const ref = current.$ref;
    if (!ref.startsWith(prefix)) throw new SkipOperation(`Unsupported $ref target ${ref}`);
    if (seen.includes(ref)) throw new SkipOperation(`Recursive $ref cycle through ${ref}`);
    if (seen.length >= OPENAPI_MAX_REF_DEPTH) throw new SkipOperation(`$ref chain exceeds depth ${OPENAPI_MAX_REF_DEPTH}`);
    seen.push(ref);
    current = resolvePointer(gen.doc, ref);
  }
  return current;
}

const DATA_KEYS = new Set(['example', 'examples', 'default', 'enum', 'const']);

function assertLocalRefs(value: unknown): void {
  const stack: { value: unknown; propertyMap: boolean }[] = [{ value, propertyMap: false }];
  while (stack.length) {
    const current = stack.pop()!;
    if (Array.isArray(current.value)) {
      for (const child of current.value) stack.push({ value: child, propertyMap: false });
    } else if (isObject(current.value)) {
      const node = current.value;
      if (current.propertyMap) {
        for (const child of Object.values(node)) stack.push({ value: child, propertyMap: false });
        continue;
      }
      if (Object.hasOwn(node, '$ref')) {
        const ref = node.$ref;
        if (typeof ref !== 'string') throw new OpenApiPackError('$ref must be a string');
        if (!ref.startsWith('#/')) throw new OpenApiPackError(`External or remote $ref is not allowed: ${clip(ref, 200)}`);
      }
      for (const key of Object.keys(node)) {
        if (DATA_KEYS.has(key) || key.startsWith('x-')) continue;
        stack.push({ value: node[key], propertyMap: key === 'properties' });
      }
    }
  }
}

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isSafeInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function isSafeJson(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every(isSafeJson);
  if (isObject(value)) return Object.values(value).every(isSafeJson);
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

function sortTypes(types: Iterable<string>): string[] {
  const set = new Set(types);
  if (set.has('number')) set.delete('integer');
  return TYPE_ORDER.filter(type => set.has(type));
}

function typesOf(schema: JsonSchema): string[] {
  return Array.isArray(schema.type) ? (schema.type as string[]) : typeof schema.type === 'string' ? [schema.type] : [];
}

function withType(schema: JsonSchema, types: string[]): JsonSchema {
  const sorted = sortTypes(types);
  return withMeta({ ...schema, type: sorted.length === 1 ? sorted[0] : sorted }, getMeta(schema));
}

function isObjectSchema(schema: JsonSchema): boolean {
  const types = typesOf(schema).filter(type => type !== 'null');
  return types.length === 1 && types[0] === 'object';
}

function makeNullable(schema: JsonSchema): JsonSchema {
  const { const: constant, ...rest } = schema;
  const out = withMeta(withType(rest, [...typesOf(rest), 'null']), getMeta(schema));
  if (Object.hasOwn(schema, 'const')) out.enum = constant === null ? [null] : [constant, null];
  else if (Array.isArray(schema.enum) && !schema.enum.includes(null)) out.enum = [...schema.enum, null];
  return out;
}

function followSchemaRef(schema: Record<string, unknown>, gen: GenerationContext, seen: readonly string[]): { target: unknown; seen: readonly string[] } | undefined {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/') || seen.includes(ref) || seen.length >= OPENAPI_MAX_REF_DEPTH) return undefined;
  return { target: resolvePointer(gen.doc, ref), seen: [...seen, ref] };
}

function declaredRequired(schema: unknown, gen: GenerationContext, depth: number, seen: readonly string[] = []): string[] {
  if (depth > OPENAPI_MAX_REF_DEPTH || !isObject(schema)) return [];
  spendNodes(gen, 1);
  const own = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : [];
  const next = followSchemaRef(schema, gen, seen);
  const target = next ? declaredRequired(next.target, gen, depth + 1, next.seen) : [];
  const members = Array.isArray(schema.allOf) ? schema.allOf.flatMap(member => declaredRequired(member, gen, depth + 1, seen)) : [];
  return [...own, ...target, ...members];
}

function withRequired(schema: JsonSchema, extra: readonly string[]): JsonSchema {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const current = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return withMeta({ ...schema, required: [...new Set([...current, ...extra])].filter(key => Object.hasOwn(properties, key)).sort(compare) }, getMeta(schema));
}

function isAnnotationOnly(schema: unknown): boolean {
  return isObject(schema) && Object.keys(schema).every(key => REF_ANNOTATION_KEYS.has(key) || key.startsWith('x-'));
}

function siblingConstraints(schema: Record<string, unknown>, exclude: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) if (!exclude.includes(key) && !REF_ANNOTATION_KEYS.has(key) && !key.startsWith('x-')) out[key] = schema[key];
  return out;
}

function rawPropertySchema(schema: unknown, key: string, gen: GenerationContext, depth: number, seen: readonly string[] = []): unknown {
  if (depth > OPENAPI_MAX_REF_DEPTH || !isObject(schema)) return undefined;
  spendNodes(gen, 1);
  if (isObject(schema.properties) && Object.hasOwn(schema.properties, key)) return schema.properties[key];
  const next = followSchemaRef(schema, gen, seen);
  if (next) {
    const found = rawPropertySchema(next.target, key, gen, depth + 1, next.seen);
    if (found !== undefined) return found;
  }
  if (Array.isArray(schema.allOf)) {
    for (const member of schema.allOf) {
      const found = rawPropertySchema(member, key, gen, depth + 1, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function enforceRequired(result: JsonSchema, schema: Record<string, unknown>, cx: SchemaContext, where: string, deferRequired: boolean): JsonSchema {
  if (!typesOf(result).includes('object')) return result;
  const required = [...new Set(declaredRequired(schema, cx.gen, 0))];
  const merged = withRequired(result, required);
  if (deferRequired) return merged;
  const properties = isObject(merged.properties) ? merged.properties : {};
  const flag = cx.mode === 'input' ? 'readOnly' : 'writeOnly';
  const omitted = getMeta(merged).omitted;
  const missing = required.filter(key => !Object.hasOwn(properties, key) && !omitted.has(key) && !hasSchemaFlag(rawPropertySchema(schema, key, cx.gen, 0), flag, cx.gen)).sort(compare);
  reportMissingRequired(missing, cx, where);
  return merged;
}

function reportMissingRequired(missing: readonly string[], cx: SchemaContext, where: string): void {
  if (!missing.length) return;
  const message = `${where}: required properties without definitions (${missing.join(', ')})`;
  if (cx.mode === 'input') throw new SkipOperation(message);
  warn(cx.gen, `${message} dropped`);
}

function compositeList(schema: Record<string, unknown>, keyword: 'allOf' | 'oneOf' | 'anyOf', where: string): unknown[] {
  const list = schema[keyword];
  if (!Array.isArray(list) || !list.length) throw new SkipOperation(`${where}: ${keyword} must be a non-empty array`);
  return list;
}

function isTypeAgnosticConstraint(member: unknown): member is Record<string, unknown> {
  return isObject(member) && member.type === undefined && !STRUCTURAL_KEYWORDS.some(key => Object.hasOwn(member, key)) && impliedTypes(member).length > 0;
}

function convertAllOf(list: readonly unknown[], cx: SchemaContext, depth: number, stack: readonly string[], where: string): JsonSchema {
  const constraining = list.filter(member => !isAnnotationOnly(member));
  const typed = constraining.filter(member => !isTypeAgnosticConstraint(member));
  const convert = (members: readonly unknown[]): JsonSchema => members.map(member => convertSchema(member, cx, depth + 1, stack, where, true)).reduce((acc, member) => intersectSchemas(acc, member, where));
  if (!typed.length) return convert(constraining.length ? constraining : [{}]);
  const agnostic = constraining.filter(isTypeAgnosticConstraint);
  return agnostic.reduce((acc, member) => applySiblingConstraints(acc, siblingConstraints(member, []), cx, depth, stack, where), convert(typed));
}

const isNullSchema = (schema: JsonSchema): boolean => typesOf(schema).length === 1 && typesOf(schema)[0] === 'null';
const canonical = (value: unknown): string => canonicalizeConnectJson(value);

function semanticForm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semanticForm);
  if (!isObject(value)) return value;
  const form: Record<string, unknown> = {};
  for (const key of Object.keys(value)) form[key] = semanticForm(value[key]);
  const meta = SCHEMA_META.get(value as JsonSchema);
  if (!meta) return form;
  return {
    schema: form,
    meta: {
      omitted: [...meta.omitted].sort(compare),
      ...(meta.additionalPropertiesSchema ? { additionalPropertiesSchema: semanticForm(meta.additionalPropertiesSchema) } : {}),
      ...(meta.additionalPropertiesError !== undefined ? { additionalPropertiesError: meta.additionalPropertiesError } : {}),
    },
  };
}

function distinctByCanonical<T>(values: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const value of values) {
    const key = canonical(semanticForm(value));
    if (!seen.has(key)) seen.set(key, value);
  }
  return [...seen.values()];
}

function typeFamily(type: string): string {
  return type === 'integer' ? 'number' : type;
}

function unionInputSchemas(members: readonly JsonSchema[], keyword: 'oneOf' | 'anyOf', where: string): JsonSchema {
  if (members.length === 1) return members[0]!;
  const exclusive = keyword === 'oneOf';
  const nullBearing = members.filter(member => matchesJsonSchema(null, member));
  const variants = members.filter(member => !isNullSchema(member));
  const distinct = distinctByCanonical(variants);
  const enumerated = variants.every(variant => allowedValues(variant) !== undefined);
  if (exclusive && nullBearing.length > 1 && (!variants.length || !enumerated)) throw contradiction(where, 'oneOf matches null in multiple branches');
  if (exclusive && !enumerated && distinct.length !== variants.length) throw new SkipOperation(`${where}: oneOf variants overlap, so no single flat schema represents them exactly`);
  if (!variants.length) return { type: 'null' };
  if (distinct.length === 1 && !(exclusive && enumerated && (variants.length > 1 || nullBearing.length > 1))) {
    const only = distinct[0]!;
    return nullBearing.length ? makeNullable(only) : only;
  }
  const variantTypes = variants.map(variant => typesOf(variant).filter(type => type !== 'null'));
  if (variantTypes.some(types => types.includes('object') || types.includes('array'))) {
    if (variantTypes.every(types => types.every(type => type === 'object' || type === 'array'))) throw new SkipOperation(`${where}: ${keyword} with multiple object or array variants cannot be represented in an input schema without losing variants`);
    throw new SkipOperation(`${where}: ${keyword} mixing objects with other types is not supported`);
  }
  if (enumerated) {
    const counts = new Map<string, { value: unknown; count: number }>();
    for (const member of members) {
      const values = new Map<string, unknown>();
      for (const value of allowedValues(member) ?? [null]) {
        const key = canonical(value);
        if (!values.has(key)) values.set(key, value);
      }
      for (const [key, value] of values) {
        const entry = counts.get(key);
        if (entry) entry.count++;
        else counts.set(key, { value, count: 1 });
      }
    }
    const values = [...counts.values()].filter(entry => !exclusive || entry.count === 1).map(entry => entry.value);
    if (!values.length) throw contradiction(where, `no value satisfies exactly one ${keyword} variant`);
    const types = sortTypes(values.map(jsonType));
    const out: JsonSchema = { type: types.length === 1 ? types[0] : types };
    const scoped = [...(types.includes('string') ? STRING_KEYWORDS : []), ...(types.includes('integer') || types.includes('number') ? NUMBER_KEYWORDS : [])];
    for (const key of scoped) {
      const shared = variants.map(variant => variant[key]);
      if (shared.every(value => value !== undefined && canonical(value) === canonical(shared[0]))) out[key] = shared[0];
    }
    out.enum = structuredClone(values);
    return out;
  }
  if (variants.some(variant => allowedValues(variant) !== undefined)) throw new SkipOperation(`${where}: ${keyword} mixing enumerated and open variants cannot be represented in an input schema`);
  const families = variantTypes.flatMap(types => [...new Set(types.map(typeFamily))]);
  if (new Set(families).size !== families.length) throw new SkipOperation(`${where}: ${keyword} variants with overlapping types and differing constraints cannot be represented in an input schema`);
  const out: JsonSchema = withType({}, [...variantTypes.flat(), ...(nullBearing.length ? ['null'] : [])]);
  for (const variant of variants) {
    for (const key of [...STRING_KEYWORDS, ...NUMBER_KEYWORDS]) if (variant[key] !== undefined) out[key] = variant[key];
  }
  return out;
}

function widenKeywords(out: JsonSchema, members: readonly JsonSchema[], lows: readonly string[], highs: readonly (readonly [string, number | undefined])[], exact: readonly string[]): void {
  if (!members.length) return;
  for (const key of lows) {
    const values = members.map(member => member[key]);
    if (values.every(value => typeof value === 'number')) out[key] = Math.min(...(values as number[]));
  }
  for (const [key, fallback] of highs) {
    const values = members.map(member => (typeof member[key] === 'number' ? (member[key] as number) : fallback));
    if (members.some(member => typeof member[key] === 'number') && values.every(value => value !== undefined)) out[key] = Math.max(...(values as number[]));
  }
  for (const key of exact) {
    const first = members[0]![key];
    if (first === undefined) continue;
    const expected = canonical(first);
    if (members.every(member => member[key] !== undefined && canonical(member[key]) === expected)) out[key] = first;
  }
}

function outputValues(schema: JsonSchema): unknown[] | undefined {
  return allowedValues(schema) ?? (isNullSchema(schema) ? [null] : undefined);
}

function unionSchemas(schemas: readonly JsonSchema[], where: string): JsonSchema {
  const distinct = distinctByCanonical(schemas);
  if (distinct.length === 1) return distinct[0]!;
  const typeLists = distinct.map(typesOf);
  const out = withType({}, typeLists.flat());
  const members = (kinds: readonly string[]): JsonSchema[] => distinct.filter((_, index) => typeLists[index]!.some(type => kinds.includes(type)));
  widenKeywords(out, members(['string']), ['minLength'], [['maxLength', DEFAULT_MAX_LENGTH]], ['pattern', 'format']);
  widenKeywords(out, members(['integer', 'number']), ['minimum'], [['maximum', undefined]], []);
  const arrays = members(['array']);
  widenKeywords(out, arrays, ['minItems'], [['maxItems', DEFAULT_MAX_ITEMS]], []);
  const items = arrays.map(member => member.items).filter(isObject);
  if (items.length) out.items = unionSchemas(items, `${where}[]`);
  const objects = members(['object']);
  if (objects.length) {
    const grouped = new Map<string, JsonSchema[]>();
    for (const member of objects) {
      const source = isObject(member.properties) ? (member.properties as Record<string, JsonSchema>) : {};
      for (const key of Object.keys(source)) {
        const list = grouped.get(key);
        if (list) list.push(source[key]!);
        else grouped.set(key, [source[key]!]);
      }
    }
    const properties: Record<string, JsonSchema> = {};
    for (const key of [...grouped.keys()].sort(compare)) properties[key] = unionSchemas(grouped.get(key)!, `${where}.${key}`);
    const requiredLists = objects.map(member => new Set(Array.isArray(member.required) ? (member.required as string[]) : []));
    out.properties = properties;
    out.required = [...requiredLists[0]!].filter(key => requiredLists.every(list => list.has(key))).sort(compare);
    if (objects.every(member => member.additionalProperties === false)) out.additionalProperties = false;
  }
  const valueLists = distinct.map(outputValues);
  if (valueLists.every(list => list !== undefined)) {
    const values = new Map<string, unknown>();
    for (const list of valueLists) {
      for (const value of list!) {
        const key = canonical(value);
        if (!values.has(key)) values.set(key, value);
      }
    }
    const collected = [...values.values()];
    if (collected.length === 1 && distinct.every(member => Object.hasOwn(member, 'const'))) out.const = structuredClone(collected[0]);
    else out.enum = structuredClone(collected);
  }
  return out;
}

function unionOutputSchemas(schemas: readonly JsonSchema[], where: string): JsonSchema {
  if (!schemas.length) throw new SkipOperation(`${where}: empty output union`);
  const combined = unionSchemas(schemas, where);
  if (!validateJsonSchema(combined)) throw new SkipOperation(`${where}: combined output schema failed validation`);
  return combined;
}

function convertUnion(list: readonly unknown[], keyword: 'oneOf' | 'anyOf', cx: SchemaContext, depth: number, stack: readonly string[], where: string): JsonSchema {
  const members = list.map(member => convertSchema(member, cx, depth + 1, stack, where));
  if (cx.mode === 'output') return members.length === 1 ? members[0]! : unionOutputSchemas(members, where);
  return unionInputSchemas(members, keyword, where);
}

function convertComposite(schema: Record<string, unknown>, cx: SchemaContext, depth: number, stack: readonly string[], where: string, deferRequired: boolean): JsonSchema {
  const parts: JsonSchema[] = [];
  if (schema.allOf !== undefined) parts.push(convertAllOf(compositeList(schema, 'allOf', where), cx, depth, stack, where));
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    if (schema[keyword] !== undefined) parts.push(convertUnion(compositeList(schema, keyword, where), keyword, cx, depth, stack, where));
  }
  const combined = parts.reduce((acc, part) => intersectSchemas(acc, part, where));
  const constrained = applySiblingConstraints(combined, siblingConstraints(schema, ['allOf', 'oneOf', 'anyOf', 'not']), cx, depth, stack, where);
  const required = enforceRequired(constrained, schema, cx, where, deferRequired);
  const itemized = deferRequired ? required : withDefaultItems(required, cx.gen, where);
  const result = schema.nullable === true && !typesOf(itemized).includes('null') ? makeNullable(itemized) : itemized;
  return typeof schema.description === 'string' ? withMeta({ ...result, description: clip(schema.description, MAX_DESCRIPTION_LENGTH) }, getMeta(result)) : result;
}

function impliedTypes(schema: Record<string, unknown>): string[] {
  const types: string[] = [];
  if (schema.minItems !== undefined || schema.maxItems !== undefined) types.push('array');
  if (STRING_KEYWORDS.some(key => schema[key] !== undefined)) types.push('string');
  if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'].some(key => schema[key] !== undefined)) types.push('number');
  return types;
}

function numericLimit(schema: Record<string, unknown>, integer: boolean, lower: boolean, cx: SchemaContext, where: string): number | undefined {
  const inclusiveKey = lower ? 'minimum' : 'maximum';
  const exclusiveKey = lower ? 'exclusiveMinimum' : 'exclusiveMaximum';
  const candidates: { value: number; exclusive: boolean }[] = [];
  const inclusive = schema[inclusiveKey];
  const exclusive = schema[exclusiveKey];
  if (typeof inclusive === 'number' && Number.isFinite(inclusive)) candidates.push({ value: inclusive, exclusive: exclusive === true });
  if (typeof exclusive === 'number' && Number.isFinite(exclusive)) candidates.push({ value: exclusive, exclusive: true });
  if (!candidates.length) return undefined;
  if (integer) {
    let best: number | undefined;
    for (const candidate of candidates) {
      const bound = lower
        ? (candidate.exclusive ? Math.floor(candidate.value) + 1 : Math.ceil(candidate.value))
        : (candidate.exclusive ? Math.ceil(candidate.value) - 1 : Math.floor(candidate.value));
      if (!Number.isSafeInteger(bound)) {
        if (lower ? bound > Number.MAX_SAFE_INTEGER : bound < Number.MIN_SAFE_INTEGER) throw contradiction(where, `${inclusiveKey} excludes every safe integer`);
        continue;
      }
      best = best === undefined ? bound : lower ? Math.max(best, bound) : Math.min(best, bound);
    }
    return best === 0 ? 0 : best;
  }
  const stricter = (a: { value: number; exclusive: boolean }, b: { value: number; exclusive: boolean }): boolean => (lower ? a.value > b.value : a.value < b.value) || (a.value === b.value && a.exclusive && !b.exclusive);
  const strictest = candidates.reduce((best, candidate) => (stricter(candidate, best) ? candidate : best));
  if (strictest.exclusive || !Number.isSafeInteger(strictest.value)) {
    const message = `${where}: ${strictest.exclusive ? 'exclusive ' : ''}${inclusiveKey} ${strictest.value} on a number schema cannot be enforced`;
    if (cx.mode === 'input') {
      warn(cx.gen, `${message}; operation skipped`);
      throw new SkipOperation(message);
    }
    warn(cx.gen, `${message}; relaxed ${strictest.exclusive ? 'to an inclusive bound' : 'outward to an integer bound'} in the output schema`);
  }
  const bound = lower ? Math.floor(strictest.value) : Math.ceil(strictest.value);
  if (!Number.isSafeInteger(bound)) return undefined;
  return bound === 0 ? 0 : bound;
}

function countLimit(schema: Record<string, unknown>, key: 'minLength' | 'maxLength' | 'minItems' | 'maxItems', where: string): number | undefined {
  const value = schema[key];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new SkipOperation(`${where}: ${key} must be a non-negative safe integer`);
  return value as number;
}

function copyCounts(out: JsonSchema, schema: Record<string, unknown>, minKey: 'minLength' | 'minItems', maxKey: 'maxLength' | 'maxItems', where: string): void {
  const min = countLimit(schema, minKey, where);
  const max = countLimit(schema, maxKey, where);
  if (min !== undefined && max !== undefined && min > max) throw contradiction(where, `${minKey} exceeds ${maxKey}`);
  if (min !== undefined) out[minKey] = min;
  if (max !== undefined) out[maxKey] = max;
}

function applyDefaultMax(out: JsonSchema, minKey: 'minLength' | 'minItems', maxKey: 'maxLength' | 'maxItems', fallback: number, where: string): void {
  if (typeof out[maxKey] !== 'number') out[maxKey] = fallback;
  const min = out[minKey];
  const max = out[maxKey] as number;
  if (typeof min !== 'number' || min <= max) return;
  if (max === fallback) throw new SkipOperation(`${where}: ${minKey} ${min} exceeds the default ${maxKey} ${fallback}`);
  throw contradiction(where, `${minKey} exceeds ${maxKey}`);
}

function finalizeValues(out: JsonSchema, gen: GenerationContext, where: string): void {
  const { description: _description, enum: values, const: constant, default: fallback, ...constraints } = out;
  if (Object.hasOwn(out, 'const') && !matchesJsonSchema(constant, constraints)) throw contradiction(where, 'const value violates the default length or item limits');
  if (Array.isArray(values)) {
    const kept = values.filter(value => matchesJsonSchema(value, constraints));
    if (!kept.length) throw contradiction(where, 'no enum value satisfies the default length or item limits');
    if (kept.length < values.length) {
      warn(gen, `${where}: enum values exceeding the default length or item limits were dropped`);
      out.enum = kept;
    }
  }
  if (fallback === undefined) return;
  const { default: _default, description: _text, ...bounds } = out;
  if (!matchesJsonSchema(fallback, bounds)) delete out.default;
}

function untypedScalarSchema(gen: GenerationContext, where: string): JsonSchema {
  warn(gen, `${where}: untyped schema restricted to scalar values`);
  return { type: [...UNTYPED_SCALAR_TYPES] };
}

function untypedTypes(schema: Record<string, unknown>, gen: GenerationContext, where: string): string[] {
  const implied = impliedTypes(schema);
  if (!implied.includes('array')) return typesOf(untypedScalarSchema(gen, where));
  warn(gen, `${where}: untyped schema restricted to scalar and array values`);
  return sortTypes([...UNTYPED_SCALAR_TYPES, ...implied]);
}

function withDefaultItems(schema: JsonSchema, gen: GenerationContext, where: string): JsonSchema {
  if (!typesOf(schema).includes('array') || isObject(schema.items)) return schema;
  return withMeta({ ...schema, items: untypedScalarSchema(gen, `${where}[]`) }, getMeta(schema));
}

function assertPatternLength(out: JsonSchema, where: string): void {
  if (typeof out.pattern === 'string' && typeof out.minLength === 'number' && out.minLength > PATTERN_MAX_MATCH_LENGTH) {
    throw contradiction(where, `pattern cannot match strings longer than ${PATTERN_MAX_MATCH_LENGTH} characters`);
  }
}

function finalizeSchema(schema: JsonSchema, gen: GenerationContext, where: string): JsonSchema {
  const types = typesOf(schema);
  const out: JsonSchema = { ...withDefaultItems(schema, gen, where) };
  if (types.includes('string')) {
    applyDefaultMax(out, 'minLength', 'maxLength', DEFAULT_MAX_LENGTH, where);
    assertPatternLength(out, where);
  }
  if (types.includes('array')) {
    if (isObject(out.items)) out.items = finalizeSchema(out.items, gen, `${where}[]`);
    applyDefaultMax(out, 'minItems', 'maxItems', DEFAULT_MAX_ITEMS, where);
  }
  if (types.includes('object')) {
    const source = isObject(out.properties) ? (out.properties as Record<string, JsonSchema>) : {};
    const properties: Record<string, JsonSchema> = {};
    for (const key of Object.keys(source).sort(compare)) properties[key] = finalizeSchema(source[key]!, gen, `${where}.${key}`);
    out.properties = properties;
    out.required = Array.isArray(out.required) ? [...(out.required as string[])] : [];
    out.additionalProperties = false;
  }
  finalizeValues(out, gen, where);
  return out;
}

function contradiction(where: string, detail: string): SkipOperation {
  return new SkipOperation(`${where}: contradictory schema constraints (${detail})`);
}

function intersectTypes(a: readonly string[], b: readonly string[]): string[] {
  const out = new Set<string>();
  for (const type of a) {
    if (b.includes(type)) out.add(type);
    else if ((type === 'integer' && b.includes('number')) || (type === 'number' && b.includes('integer'))) out.add('integer');
  }
  return sortTypes(out);
}

function allowedValues(schema: JsonSchema): unknown[] | undefined {
  if (Object.hasOwn(schema, 'const')) return [schema.const];
  return Array.isArray(schema.enum) ? schema.enum : undefined;
}

function intersectSchemas(a: JsonSchema, b: JsonSchema, where: string): JsonSchema {
  const types = intersectTypes(typesOf(a), typesOf(b));
  if (!types.length) throw contradiction(where, 'no common type');
  const out: JsonSchema = { type: types.length === 1 ? types[0] : types };
  const description = typeof b.description === 'string' ? b.description : a.description;
  if (typeof description === 'string') out.description = description;
  for (const [low, high] of BOUND_PAIRS) {
    const lows = [a[low], b[low]].filter((value): value is number => typeof value === 'number');
    const highs = [a[high], b[high]].filter((value): value is number => typeof value === 'number');
    if (lows.length) out[low] = Math.max(...lows);
    if (highs.length) out[high] = Math.min(...highs);
    if (lows.length && highs.length && (out[low] as number) > (out[high] as number)) throw contradiction(where, `${low} exceeds ${high}`);
  }
  for (const key of ['pattern', 'format'] as const) {
    const values = [...new Set([a[key], b[key]].filter((value): value is string => typeof value === 'string'))];
    if (values.length > 1) throw contradiction(where, `conflicting ${key}`);
    if (values.length) out[key] = values[0];
  }
  if (types.includes('array')) {
    const items = [a.items, b.items].filter(isObject);
    if (items.length) out.items = items.length === 2 ? intersectSchemas(items[0]!, items[1]!, `${where}[]`) : items[0];
  }
  const metaA = getMeta(a);
  const metaB = getMeta(b);
  const omitted = new Set([...metaA.omitted, ...metaB.omitted]);
  let additionalPropertiesSchema: JsonSchema | undefined;
  let additionalPropertiesError: string | undefined;
  if (types.includes('object')) {
    const left = isObject(a.properties) ? (a.properties as Record<string, JsonSchema>) : {};
    const right = isObject(b.properties) ? (b.properties as Record<string, JsonSchema>) : {};
    const extraLeft = metaA.additionalPropertiesSchema;
    const extraRight = metaB.additionalPropertiesSchema;
    let closed = a.additionalProperties === false || b.additionalProperties === false;
    if (extraLeft && extraRight) {
      try {
        additionalPropertiesSchema = intersectSchemas(extraLeft, extraRight, `${where}{}`);
      } catch (error) {
        if (!(error instanceof SkipOperation)) throw error;
        closed = true;
      }
    } else {
      additionalPropertiesSchema = extraLeft ?? extraRight;
    }
    const required = new Set([a.required, b.required].flatMap(list => (Array.isArray(list) ? (list as string[]) : [])));
    const properties: Record<string, JsonSchema> = {};
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(compare)) {
      if (omitted.has(key)) continue;
      const inLeft = Object.hasOwn(left, key);
      const inRight = Object.hasOwn(right, key);
      if ((!inLeft && a.additionalProperties === false) || (!inRight && b.additionalProperties === false)) {
        if (required.has(key)) throw contradiction(`${where}.${key}`, 'required property forbidden by additionalProperties: false');
        continue;
      }
      if (!inLeft && metaA.additionalPropertiesError !== undefined) throw new SkipOperation(metaA.additionalPropertiesError);
      if (!inRight && metaB.additionalPropertiesError !== undefined) throw new SkipOperation(metaB.additionalPropertiesError);
      const at = `${where}.${key}`;
      if (inLeft && inRight) properties[key] = intersectSchemas(left[key]!, right[key]!, at);
      else if (inLeft) properties[key] = extraRight ? intersectSchemas(left[key]!, extraRight, at) : left[key]!;
      else properties[key] = extraLeft ? intersectSchemas(right[key]!, extraLeft, at) : right[key]!;
    }
    out.properties = properties;
    out.required = [...required].filter(key => Object.hasOwn(properties, key)).sort(compare);
    additionalPropertiesError = metaA.additionalPropertiesError ?? metaB.additionalPropertiesError;
    if (closed) {
      out.additionalProperties = false;
      additionalPropertiesSchema = undefined;
      additionalPropertiesError = undefined;
    }
  }
  if (!types.includes('string')) for (const key of STRING_KEYWORDS) delete out[key];
  if (!types.includes('integer') && !types.includes('number')) for (const key of NUMBER_KEYWORDS) delete out[key];
  if (!types.includes('array')) for (const key of ARRAY_KEYWORDS) delete out[key];
  if (!types.includes('object')) for (const key of OBJECT_KEYWORDS) delete out[key];
  const left = allowedValues(a);
  const right = allowedValues(b);
  if (left || right) {
    const shared = right ? new Set(right.map(canonical)) : undefined;
    const candidates = left && shared ? left.filter(value => shared.has(canonical(value))) : (left ?? right)!;
    const values = candidates.filter(value => matchesJsonSchema(value, out));
    if (!values.length) throw contradiction(where, 'no allowed value satisfies every constraint');
    if (values.length === 1 && (Object.hasOwn(a, 'const') || Object.hasOwn(b, 'const'))) out.const = structuredClone(values[0]);
    else out.enum = structuredClone(values);
  }
  const fallback = Object.hasOwn(b, 'default') ? b.default : a.default;
  if (fallback !== undefined && matchesJsonSchema(fallback, out)) out.default = fallback;
  return withMeta(out, { omitted, ...(additionalPropertiesSchema ? { additionalPropertiesSchema } : {}), ...(additionalPropertiesError !== undefined ? { additionalPropertiesError } : {}) });
}

function applySiblingConstraints(base: JsonSchema, constraints: Record<string, unknown>, cx: SchemaContext, depth: number, stack: readonly string[], where: string): JsonSchema {
  if (!Object.keys(constraints).length) return base;
  const types = typesOf(base);
  const seed: Record<string, unknown> = {
    type: types.length === 1 ? types[0] : [...types],
    ...(types.includes('array') && isObject(base.items) ? { items: base.items } : {}),
    ...constraints,
  };
  const merged = intersectSchemas(base, convertSchema(seed, cx, depth + 1, stack, where, true), where);
  return Array.isArray(constraints.required) ? withRequired(merged, constraints.required.filter((key): key is string => typeof key === 'string')) : merged;
}

function hasSchemaFlag(schema: unknown, flag: 'readOnly' | 'writeOnly', gen: GenerationContext, depth = 0, seen: readonly string[] = []): boolean {
  if (depth > OPENAPI_MAX_REF_DEPTH || !isObject(schema)) return false;
  spendNodes(gen, 1);
  if (schema[flag] === true) return true;
  const next = followSchemaRef(schema, gen, seen);
  if (next && hasSchemaFlag(next.target, flag, gen, depth + 1, next.seen)) return true;
  return Array.isArray(schema.allOf) && schema.allOf.some(member => hasSchemaFlag(member, flag, gen, depth + 1, seen));
}

function restrictValues(out: JsonSchema, schema: Record<string, unknown>, cx: SchemaContext, where: string): void {
  const hasConst = Object.hasOwn(schema, 'const');
  if (!Array.isArray(schema.enum) && !hasConst) return;
  const keyword = hasConst ? 'const' : 'enum';
  let values: unknown[] = Array.isArray(schema.enum) ? schema.enum : [];
  if (hasConst) values = !Array.isArray(schema.enum) || values.some(value => isSafeJson(value) && isSafeJson(schema.const) && canonical(value) === canonical(schema.const)) ? [schema.const] : [];
  if (schema.nullable === true && !values.includes(null)) values = [...values, null];
  const { description: _description, ...constraints } = out;
  const matching = values.filter(value => matchesJsonSchema(value, constraints));
  if (matching.some(value => !isSafeJson(value))) {
    const message = `${where}: ${keyword} values cannot be represented exactly in a Connect schema`;
    if (cx.mode === 'input') throw new SkipOperation(message);
    warn(cx.gen, `${message}; ${keyword} dropped from the output schema`);
    return;
  }
  if (!matching.length) throw contradiction(where, `no ${keyword} value satisfies the schema`);
  if (matching.length < values.length) warn(cx.gen, `${where}: ${keyword} values incompatible with the schema were dropped`);
  if (hasConst && matching.length === 1) out.const = structuredClone(matching[0]);
  else out.enum = structuredClone(matching);
}

function convertSchema(schema: unknown, cx: SchemaContext, depth: number, stack: readonly string[], where: string, deferRequired = false): JsonSchema {
  if (depth > OPENAPI_MAX_REF_DEPTH) throw new SkipOperation(`${where}: schema nesting exceeds depth ${OPENAPI_MAX_REF_DEPTH}`);
  spendNodes(cx.gen, 1);
  if (schema === false) throw new SkipOperation(`${where}: false schemas are not supported`);
  if (schema === undefined || schema === true) schema = {};
  if (!isObject(schema)) throw new SkipOperation(`${where}: schema must be an object`);
  if (schema.not !== undefined) {
    if (cx.mode === 'input') throw new SkipOperation(`${where}: "not" schemas are not supported`);
    warn(cx.gen, `${where}: "not" constraint ignored in output schema`);
  }
  const unsupported = UNSUPPORTED_VALIDATION_KEYWORDS.filter(key => Object.hasOwn(schema, key));
  if (unsupported.length) {
    const message = `${where}: unsupported validation keywords (${unsupported.join(', ')})`;
    if (cx.mode === 'input') throw new SkipOperation(`${message} cannot be enforced in an input schema`);
    warn(cx.gen, `${message} ignored in output schema`);
  }
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (!ref.startsWith('#/components/schemas/')) throw new SkipOperation(`${where}: unsupported $ref target ${ref}`);
    if (stack.includes(ref)) throw new SkipOperation(`${where}: recursive $ref cycle through ${ref}`);
    const refStack = [...stack, ref];
    const converted = convertSchema(resolvePointer(cx.gen.doc, ref), cx, depth + 1, refStack, where, deferRequired);
    const constrained = applySiblingConstraints(converted, siblingConstraints(schema, ['$ref', 'not']), cx, depth, refStack, where);
    const required = enforceRequired(constrained, schema, cx, where, deferRequired);
    const result = schema.nullable === true && !typesOf(required).includes('null') ? makeNullable(required) : required;
    return typeof schema.description === 'string' ? withMeta({ ...result, description: clip(schema.description, MAX_DESCRIPTION_LENGTH) }, getMeta(result)) : result;
  }
  if (schema.allOf !== undefined || schema.oneOf !== undefined || schema.anyOf !== undefined) return convertComposite(schema, cx, depth, stack, where, deferRequired);
  let types: string[];
  if (typeof schema.type === 'string') types = [schema.type];
  else if (Array.isArray(schema.type) && schema.type.length && schema.type.every(type => typeof type === 'string')) types = [...(schema.type as string[])];
  else if (schema.type !== undefined) throw new SkipOperation(`${where}: invalid schema type`);
  else if (isObject(schema.properties) || schema.additionalProperties !== undefined || Array.isArray(schema.required)) types = ['object'];
  else if (schema.items !== undefined) types = ['array'];
  else if (Array.isArray(schema.enum) && schema.enum.length) types = schema.enum.map(jsonType);
  else if (Object.hasOwn(schema, 'const')) types = [jsonType(schema.const)];
  else types = untypedTypes(schema, cx.gen, where);
  const unknownType = types.find(type => !(TYPE_ORDER as readonly string[]).includes(type));
  if (unknownType) throw new SkipOperation(`${where}: unsupported schema type "${unknownType}"`);
  if (schema.nullable === true) types.push('null');
  types = sortTypes(types);
  const out: JsonSchema = { type: types.length === 1 ? types[0] : types };
  if (typeof schema.description === 'string' && schema.description.trim()) out.description = clip(schema.description.trim(), MAX_DESCRIPTION_LENGTH);
  if (types.includes('string')) {
    copyCounts(out, schema, 'minLength', 'maxLength', where);
    if (typeof schema.pattern === 'string') {
      if (validateJsonSchema({ type: 'string', pattern: schema.pattern })) out.pattern = schema.pattern;
      else if (cx.mode === 'input') throw new SkipOperation(`${where}: unsafe or invalid regex pattern`);
      else warn(cx.gen, `${where}: unsafe or invalid regex pattern dropped from output schema`);
    }
    if (typeof schema.format === 'string' && KEPT_FORMATS.has(schema.format)) out.format = schema.format;
    assertPatternLength(out, where);
  }
  if (types.includes('integer') || types.includes('number')) {
    const integer = !types.includes('number');
    const lower = numericLimit(schema, integer, true, cx, where);
    const upper = numericLimit(schema, integer, false, cx, where);
    if (lower !== undefined && upper !== undefined && lower > upper) throw contradiction(where, 'minimum exceeds maximum');
    if (lower !== undefined) out.minimum = lower;
    if (upper !== undefined) out.maximum = upper;
  }
  if (types.includes('array')) {
    if (schema.items !== undefined || !deferRequired) out.items = convertSchema(schema.items, cx, depth + 1, stack, `${where}[]`);
    copyCounts(out, schema, 'minItems', 'maxItems', where);
  }
  if (types.includes('object')) {
    if (schema.properties !== undefined && !isObject(schema.properties)) throw new SkipOperation(`${where}: properties must be an object`);
    const source = (schema.properties ?? {}) as Record<string, unknown>;
    const properties: Record<string, JsonSchema> = {};
    const omitted = new Set<string>();
    for (const key of Object.keys(source).sort(compare)) {
      const child = source[key];
      if (hasSchemaFlag(child, cx.mode === 'input' ? 'readOnly' : 'writeOnly', cx.gen)) { omitted.add(key); continue; }
      properties[key] = convertSchema(child, cx, depth + 1, stack, `${where}.${key}`);
    }
    const declared = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : [];
    if (!deferRequired) reportMissingRequired([...new Set(declared.filter(key => !Object.hasOwn(properties, key) && !omitted.has(key)))].sort(compare), cx, where);
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) warn(cx.gen, `${where}: additionalProperties closed to keep the schema closed`);
    out.properties = properties;
    out.required = [...new Set(declared.filter(key => Object.hasOwn(properties, key)))].sort(compare);
    if (schema.additionalProperties === false) out.additionalProperties = false;
    withMeta(out, { omitted, ...convertAdditionalProperties(schema.additionalProperties, cx, depth, stack, where) });
  }
  restrictValues(out, schema, cx, where);
  const { description: _description, ...constraints } = out;
  if (['string', 'number', 'boolean'].includes(typeof schema.default) && isSafeJson(schema.default) && matchesJsonSchema(schema.default, constraints)) out.default = schema.default;
  return out;
}

function convertAdditionalProperties(value: unknown, cx: SchemaContext, depth: number, stack: readonly string[], where: string): Pick<SchemaMeta, 'additionalPropertiesSchema' | 'additionalPropertiesError'> {
  if (!isObject(value) || isAnnotationOnly(value)) return {};
  try {
    return { additionalPropertiesSchema: convertSchema(value, cx, depth + 1, stack, `${where}{}`) };
  } catch (error) {
    if (!(error instanceof SkipOperation)) throw error;
    return cx.mode === 'input' ? { additionalPropertiesError: error.message } : {};
  }
}

function mediaType(key: string): { base: string; contentType: string } | undefined {
  const [rawBase, ...rawParameters] = key.split(';');
  const base = rawBase!.trim().toLowerCase();
  const parameters: string[] = [];
  for (const raw of rawParameters) {
    const text = raw.trim();
    if (!text) continue;
    const eq = text.indexOf('=');
    if (eq <= 0) return undefined;
    const name = text.slice(0, eq).trim().toLowerCase();
    const value = text.slice(eq + 1).trim();
    if (!name || !value) return undefined;
    const unquoted = value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    if (name === 'charset' && unquoted.toLowerCase() === 'utf-8') continue;
    parameters.push(`${name}=${value}`);
  }
  return { base, contentType: [base, ...parameters.sort(compare)].join('; ') };
}

const isJsonMediaBase = (base: string): boolean => base === 'application/json' || /^application\/[a-z0-9.+-]*\+json$/.test(base);

function jsonMediaEntries(content: Record<string, unknown>): { key: string; base: string; contentType: string }[] {
  return Object.keys(content).sort(compare).flatMap(key => {
    const type = mediaType(key);
    return type && isJsonMediaBase(type.base) ? [{ key, ...type }] : [];
  });
}

function pickJsonMedia(content: unknown): { contentType: string; media: Record<string, unknown> } | undefined {
  if (!isObject(content)) return undefined;
  const parsed = jsonMediaEntries(content);
  const picked = parsed.find(entry => entry.base === 'application/json') ?? parsed[0];
  const media = picked === undefined ? undefined : content[picked.key];
  return picked !== undefined && isObject(media) ? { contentType: picked.contentType, media } : undefined;
}

interface RawOperation {
  readonly path: string;
  readonly method: (typeof METHODS)[number];
  readonly operation: Record<string, unknown>;
  readonly item: Record<string, unknown>;
}

interface BuiltOperation {
  readonly baseName: string;
  readonly operationId?: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly http: OpenApiHttpBinding;
  readonly kind: CuratedConnectorTool['kind'];
  readonly sideEffects: CuratedConnectorTool['sideEffects'];
  readonly defaultRisk: CuratedConnectorTool['defaultRisk'];
  readonly annotations: ToolAnnotations;
}

function snakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function classify(method: OpenApiHttpMethod, hint: string): Pick<BuiltOperation, 'kind' | 'sideEffects' | 'defaultRisk' | 'annotations'> {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { kind: 'query', sideEffects: 'none', defaultRisk: 'low', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } };
  }
  if (method === 'PUT') {
    return { kind: 'action', sideEffects: 'idempotent', defaultRisk: 'standard', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } };
  }
  if (method === 'DELETE') {
    return { kind: 'action', sideEffects: 'idempotent', defaultRisk: 'high', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } };
  }
  const defaultRisk = HIGH_RISK_HINT.test(hint.toLowerCase()) ? 'high' : 'standard';
  return { kind: 'action', sideEffects: 'non_idempotent', defaultRisk, annotations: { readOnlyHint: false, destructiveHint: defaultRisk === 'high', idempotentHint: false, openWorldHint: true } };
}

interface ParameterOut {
  readonly name: string;
  readonly location: OpenApiParameterLocation;
  readonly required: boolean;
  readonly schema: JsonSchema;
  readonly binding: OpenApiParameterBinding;
}

function parameterBinding(parameter: Record<string, unknown>, name: string, location: OpenApiParameterLocation, contentType: string | undefined): OpenApiParameterBinding {
  if (contentType !== undefined) return { name, in: location, contentType };
  const style = parameter.style ?? DEFAULT_PARAMETER_STYLE[location];
  if (typeof style !== 'string' || !(PARAMETER_STYLES[location] as readonly string[]).includes(style)) throw new SkipOperation(`parameter "${name}" uses unsupported ${location} style ${JSON.stringify(style)}`);
  if (parameter.explode !== undefined && typeof parameter.explode !== 'boolean') throw new SkipOperation(`parameter "${name}" explode must be a boolean`);
  if (parameter.allowReserved !== undefined && typeof parameter.allowReserved !== 'boolean') throw new SkipOperation(`parameter "${name}" allowReserved must be a boolean`);
  const explode = typeof parameter.explode === 'boolean' ? parameter.explode : style === 'form';
  return { name, in: location, style: style as OpenApiParameterStyle, explode, ...(location === 'query' && parameter.allowReserved === true ? { allowReserved: true as const } : {}) };
}

function collectParameters(raw: RawOperation, gen: GenerationContext, where: string): ParameterOut[] {
  const credentials = operationCredentialParameters(raw, gen);
  const merged = new Map<string, Record<string, unknown>>();
  for (const list of [raw.item.parameters, raw.operation.parameters]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new SkipOperation('parameters must be an array');
    for (const entry of list) {
      const parameter = resolveComponent(entry, gen, '#/components/parameters/');
      if (!isObject(parameter) || typeof parameter.name !== 'string' || !parameter.name || typeof parameter.in !== 'string' || !['path', 'query', 'header', 'cookie'].includes(parameter.in)) {
        throw new SkipOperation('invalid parameter definition');
      }
      merged.set(`${parameter.in}:${parameter.in === 'header' ? parameter.name.toLowerCase() : parameter.name}`, parameter);
    }
  }
  const order = { path: 0, query: 1, header: 2, cookie: 3 } as const;
  const entries = [...merged.values()].sort((a, b) => order[a.in as keyof typeof order] - order[b.in as keyof typeof order] || compare(a.name as string, b.name as string));
  const out: ParameterOut[] = [];
  const cx: SchemaContext = { gen, mode: 'input' };
  for (const parameter of entries) {
    const name = parameter.name as string;
    const location = parameter.in as keyof typeof order;
    if (location === 'cookie') {
      if (parameter.required === true) throw new SkipOperation(`cookie parameter "${name}" is not supported`);
      warn(gen, `${where}: optional cookie parameter "${name}" ignored`);
      continue;
    }
    if (location === 'header') {
      const lower = name.toLowerCase();
      if (RAW_AUTH_HEADERS.has(lower) || credentials.headers.has(lower) || CREDENTIAL_HEADER_SUFFIX.test(lower.replace(/_/g, '-'))) {
        warn(gen, `${where}: credential header "${name}" excluded; Archway Connect injects credentials`);
        continue;
      }
    }
    if (location === 'query' && credentials.query.has(name)) {
      warn(gen, `${where}: credential query parameter "${name}" excluded; Archway Connect injects credentials`);
      continue;
    }
    let source: unknown = parameter.schema;
    let contentType: string | undefined;
    if (source === undefined) {
      if (parameter.content === undefined) throw new SkipOperation(`parameter "${name}" declares neither schema nor content`);
      const picked = pickJsonMedia(parameter.content);
      if (!picked || picked.media.schema === undefined) {
        const types = isObject(parameter.content) ? Object.keys(parameter.content).sort(compare).join(', ') : 'invalid';
        if (location === 'path' || parameter.required === true) throw new SkipOperation(`parameter "${name}" content media type (${types}) is not supported`);
        warn(gen, `${where}: optional parameter "${name}" with unsupported content (${types}) ignored`);
        continue;
      }
      source = picked.media.schema;
      contentType = picked.contentType;
    }
    const binding = parameterBinding(parameter, name, location, contentType);
    let schema = finalizeSchema(convertSchema(source, cx, 1, [], `${where} parameter ${name}`), gen, `${where} parameter ${name}`);
    if (typeof parameter.description === 'string' && parameter.description.trim() && schema.description === undefined) {
      schema = { ...schema, description: clip(parameter.description.trim(), MAX_DESCRIPTION_LENGTH) };
    }
    out.push({ name, location, required: location === 'path' || parameter.required === true, schema, binding });
  }
  return out;
}

function buildOperation(raw: RawOperation, gen: GenerationContext): BuiltOperation {
  const method = raw.method.toUpperCase() as OpenApiHttpMethod;
  const where = `${method} ${raw.path}`;
  if (raw.method === 'trace') throw new SkipOperation('TRACE operations are not supported');
  if (raw.operation.deprecated === true) throw new SkipOperation('operation is deprecated');
  const operationId = typeof raw.operation.operationId === 'string' && raw.operation.operationId.trim() ? raw.operation.operationId.trim() : undefined;
  const baseUrl = resolveOperationBaseUrl(raw, gen);
  const parameters = collectParameters(raw, gen, where);
  const placeholders = [...raw.path.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]!);
  const pathParams = parameters.filter(parameter => parameter.location === 'path').map(parameter => parameter.name);
  for (const placeholder of placeholders) if (!pathParams.includes(placeholder)) throw new SkipOperation(`path parameter "${placeholder}" is not declared`);
  for (const name of pathParams) if (!placeholders.includes(name)) throw new SkipOperation(`path parameter "${name}" is not present in the path template`);
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const parameter of parameters) {
    if (Object.hasOwn(properties, parameter.name)) throw new SkipOperation(`parameter name "${parameter.name}" is used in multiple locations`);
    properties[parameter.name] = parameter.schema;
    if (parameter.required) required.push(parameter.name);
  }
  let body: OpenApiHttpBinding['body'] = 'none';
  let requestContentType: string | undefined;
  if (raw.operation.requestBody !== undefined) {
    const requestBody = resolveComponent(raw.operation.requestBody, gen, '#/components/requestBodies/');
    if (!isObject(requestBody)) throw new SkipOperation('invalid requestBody definition');
    const picked = pickJsonMedia(requestBody.content);
    if (!picked) {
      const types = isObject(requestBody.content) ? Object.keys(requestBody.content).sort(compare).join(', ') : 'none';
      if (requestBody.required === true) throw new SkipOperation(`request body media type (${types}) is not supported`);
      warn(gen, `${where}: optional non-JSON request body ignored`);
    } else {
      if (Object.hasOwn(properties, 'body')) throw new SkipOperation('parameter name "body" collides with the request body');
      properties.body = finalizeSchema(convertSchema(picked.media.schema, { gen, mode: 'input' }, 1, [], `${where} requestBody`), gen, `${where} requestBody`);
      if (requestBody.required === true) required.push('body');
      body = 'json';
      requestContentType = picked.contentType;
    }
  }
  const sortedProperties: Record<string, JsonSchema> = {};
  for (const key of Object.keys(properties).sort(compare)) sortedProperties[key] = properties[key]!;
  const inputSchema: JsonSchema = { type: 'object', properties: sortedProperties, required: required.sort(compare), additionalProperties: false };
  if (!validateJsonSchema(inputSchema)) throw new SkipOperation('generated input schema failed validation');
  const summary = typeof raw.operation.summary === 'string' ? raw.operation.summary.trim() : '';
  const detail = typeof raw.operation.description === 'string' ? raw.operation.description.trim() : '';
  const output = buildOutputSchema(raw, gen, where);
  const byLocation = (location: ParameterOut['location']): string[] => parameters.filter(parameter => parameter.location === location).map(parameter => parameter.name).sort(compare);
  return {
    baseName: snakeCase(operationId ?? '') || snakeCase(`${raw.method}_${raw.path}`) || raw.method,
    ...(operationId ? { operationId } : {}),
    title: clip(summary || operationId || where, MAX_TITLE_LENGTH),
    description: clip(detail || summary || where, MAX_DESCRIPTION_LENGTH),
    inputSchema,
    outputSchema: output.schema,
    http: {
      method,
      path: raw.path,
      pathParams: byLocation('path'),
      queryParams: byLocation('query'),
      headerParams: byLocation('header'),
      parameters: parameters.map(parameter => parameter.binding),
      body,
      ...(requestContentType ? { requestContentType } : {}),
      ...(output.responseContentType ? { responseContentType: output.responseContentType } : {}),
      ...(output.responseContentTypes ? { responseContentTypes: output.responseContentTypes } : {}),
      ...(output.responseWrap ? { responseWrap: output.responseWrap } : {}),
      ...(output.responseWraps ? { responseWraps: output.responseWraps } : {}),
      ...(baseUrl !== undefined && baseUrl !== gen.baseUrl ? { baseUrl } : {}),
    },
    ...classify(method, `${operationId ?? ''} ${raw.path}`),
  };
}

interface ResponseOutput {
  readonly schema: JsonSchema;
  readonly contentTypes: readonly string[];
  readonly wrap: OpenApiResponseWrap;
}

interface MediaOutput {
  readonly schema: JsonSchema;
  readonly wrap: OpenApiResponseWrap;
}

function mediaOutputSchema(media: unknown, gen: GenerationContext, where: string): MediaOutput {
  if (!isObject(media) || media.schema === undefined) throw new SkipOperation(`${where}: JSON response declares no schema`);
  const converted = finalizeSchema(convertSchema(media.schema, { gen, mode: 'output' }, 1, [], where), gen, where);
  const unwrapped = typesOf(converted).length === 1 && converted.type === 'object';
  const output = unwrapped ? converted : { type: 'object', properties: { data: converted }, required: ['data'], additionalProperties: false };
  if (!validateJsonSchema(output)) throw new SkipOperation(`${where}: output schema failed validation`);
  return { schema: output, wrap: unwrapped ? 'none' : 'data' };
}

function responseOutputSchema(value: unknown, gen: GenerationContext, where: string): ResponseOutput {
  const response = resolveComponent(value, gen, '#/components/responses/');
  if (!isObject(response)) throw new SkipOperation(`${where}: invalid response definition`);
  if (response.content === undefined || (isObject(response.content) && !Object.keys(response.content).length)) return { schema: structuredClone(DEFAULT_OUTPUT_SCHEMA), contentTypes: [], wrap: 'status' };
  const content = isObject(response.content) ? response.content : {};
  const entries = jsonMediaEntries(content);
  if (!entries.length) {
    const types = isObject(response.content) ? Object.keys(response.content).sort(compare).join(', ') : 'invalid';
    throw new SkipOperation(`${where}: response media type (${types}) is not supported`);
  }
  const outputs = entries.map(entry => mediaOutputSchema(content[entry.key], gen, where));
  const wraps = new Set(outputs.map(output => output.wrap));
  if (wraps.size > 1) throw new SkipOperation(`${where}: JSON media types disagree on whether the response body is wrapped in "data"`);
  const schemas = outputs.map(output => output.schema);
  return { schema: schemas.length === 1 ? schemas[0]! : unionOutputSchemas(schemas, where), contentTypes: entries.map(entry => entry.contentType), wrap: outputs[0]!.wrap };
}

interface OperationOutput {
  readonly schema: JsonSchema;
  readonly responseContentType?: string;
  readonly responseContentTypes?: readonly string[];
  readonly responseWrap?: Exclude<OpenApiResponseWrap, 'none'>;
  readonly responseWraps?: Readonly<Record<string, OpenApiResponseWrap>>;
}

function responseWrapping(codes: readonly string[], outputs: readonly ResponseOutput[]): Pick<OperationOutput, 'responseWrap' | 'responseWraps'> {
  const kinds = new Set(outputs.map(output => output.wrap));
  if (kinds.size > 1) return { responseWraps: Object.fromEntries(codes.map((code, index) => [code, outputs[index]!.wrap])) };
  const only = outputs[0]!.wrap;
  return only === 'none' ? {} : { responseWrap: only };
}

function buildOutputSchema(raw: RawOperation, gen: GenerationContext, where: string): OperationOutput {
  const responses = raw.operation.responses;
  if (!isObject(responses)) return { schema: structuredClone(DEFAULT_OUTPUT_SCHEMA), responseWrap: 'status' };
  const success = Object.keys(responses).filter(key => /^(?:2\d\d|2XX)$/i.test(key)).sort(compare);
  const codes = success.length ? success : Object.hasOwn(responses, 'default') ? ['default'] : [];
  const outputs = codes.map(code => responseOutputSchema(responses[code], gen, `${where} response ${code}`));
  if (!outputs.length) return { schema: structuredClone(DEFAULT_OUTPUT_SCHEMA), responseWrap: 'status' };
  const schemas = outputs.map(output => output.schema);
  const schema = schemas.length === 1 ? schemas[0]! : unionOutputSchemas(schemas, `${where} responses`);
  const wrapping = responseWrapping(codes, outputs);
  const contentTypes = [...new Set(outputs.flatMap(output => output.contentTypes))].sort(compare);
  if (contentTypes.length > 1) return { schema, responseContentTypes: contentTypes, ...wrapping };
  return contentTypes.length === 1 && contentTypes[0] !== 'application/json' ? { schema, responseContentType: contentTypes[0], ...wrapping } : { schema, ...wrapping };
}

type ServerUrl = { readonly url: string } | { readonly problem: string };

function parseServerUrl(server: unknown, rootBaseUrl: string | undefined): ServerUrl {
  if (!isObject(server) || typeof server.url !== 'string') return { problem: 'url is missing' };
  const variables = isObject(server.variables) ? server.variables : {};
  let unresolved = false;
  const expanded = server.url.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const variable = Object.hasOwn(variables, name) ? variables[name] : undefined;
    if (isObject(variable) && typeof variable.default === 'string') return variable.default;
    unresolved = true;
    return '';
  });
  if (unresolved) return { problem: 'url uses a variable without a default' };
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(expanded);
  if (!absolute && rootBaseUrl === undefined) return { problem: 'url is not an absolute URL' };
  let parsed: URL;
  try {
    parsed = absolute ? new URL(expanded) : new URL(expanded, `${rootBaseUrl}/`);
  } catch {
    return { problem: 'url is not a valid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { problem: 'url must use http or https' };
  if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) return { problem: 'url must not include credentials, query or fragment' };
  return { url: parsed.href.replace(/\/+$/, '') };
}

function resolveBaseUrl(doc: Record<string, unknown>, warnings: string[]): string | undefined {
  if (!Array.isArray(doc.servers) || !doc.servers.length) return undefined;
  const result = parseServerUrl(doc.servers[0], undefined);
  if ('url' in result) return result.url;
  warnings.push(`servers[0].${result.problem}; baseUrl omitted`);
  return undefined;
}

function resolveOperationBaseUrl(raw: RawOperation, gen: GenerationContext): string | undefined {
  for (const [label, servers] of [['operation servers', raw.operation.servers], ['path servers', raw.item.servers]] as const) {
    if (servers === undefined) continue;
    if (!Array.isArray(servers)) throw new SkipOperation(`${label} must be an array`);
    if (!servers.length) continue;
    const result = parseServerUrl(servers[0], gen.baseUrl);
    if ('problem' in result) throw new SkipOperation(`${label}[0].${result.problem}`);
    return result.url;
  }
  return gen.baseUrl;
}

function resolveSecuritySchemes(doc: Record<string, unknown>, warnings: string[]): Record<string, Record<string, unknown>> {
  const components = isObject(doc.components) ? doc.components : {};
  const declared = isObject(components.securitySchemes) ? components.securitySchemes : {};
  const resolved: Record<string, Record<string, unknown>> = {};
  for (const name of Object.keys(declared).sort(compare)) {
    try {
      const scheme = resolveComponent(declared[name], { doc }, '#/components/securitySchemes/');
      if (isObject(scheme)) resolved[name] = scheme;
      else warnings.push(`security scheme "${name}" is not an object; ignored`);
    } catch (error) {
      if (!(error instanceof SkipOperation)) throw error;
      warnings.push(`security scheme "${name}" ignored: ${error.message}`);
    }
  }
  return resolved;
}

function documentDeclaresSecurity(doc: Record<string, unknown>, operations: readonly RawOperation[]): boolean {
  return doc.security !== undefined || operations.some(raw => raw.operation.security !== undefined);
}

function operationCredentialParameters(raw: RawOperation, gen: GenerationContext): { headers: Set<string>; query: Set<string> } {
  const schemes = gen.securitySchemes;
  const security = effectiveSecurity(raw, gen);
  const names = Array.isArray(security) ? [...new Set(security.filter(isObject).flatMap(requirement => Object.keys(requirement)))] : Object.keys(schemes);
  const headers = new Set<string>();
  const query = new Set<string>();
  for (const name of names) {
    const scheme = Object.hasOwn(schemes, name) ? schemes[name] : undefined;
    if (!scheme || scheme.type !== 'apiKey' || typeof scheme.name !== 'string') continue;
    if (scheme.in === 'header') headers.add(scheme.name.toLowerCase());
    if (scheme.in === 'query') query.add(scheme.name);
  }
  return { headers, query };
}

function schemeAuthKind(scheme: unknown): ConnectorAuthKind | undefined {
  if (!isObject(scheme)) return undefined;
  if (scheme.type === 'oauth2' || scheme.type === 'openIdConnect') return 'oauth2';
  if (scheme.type === 'http' || (scheme.type === 'apiKey' && (scheme.in === 'header' || scheme.in === 'query'))) return 'api_key';
  return undefined;
}

function effectiveSecurity(raw: RawOperation, gen: GenerationContext): unknown {
  if (raw.operation.security !== undefined) return raw.operation.security;
  if (!gen.declaresSecurity) return undefined;
  return Array.isArray(gen.doc.security) ? gen.doc.security : [];
}

function schemeBinding(name: string, scheme: Record<string, unknown>, rawScopes: unknown): OpenApiAuthSchemeBinding {
  const type = scheme.type as OpenApiAuthSchemeBinding['type'];
  const scopes = Array.isArray(rawScopes) ? [...new Set(rawScopes.filter((scope): scope is string => typeof scope === 'string'))].sort(compare) : [];
  return {
    scheme: name,
    type,
    ...(type === 'apiKey' && (scheme.in === 'header' || scheme.in === 'query') ? { in: scheme.in } : {}),
    ...(type === 'apiKey' && typeof scheme.name === 'string' ? { name: scheme.name } : {}),
    ...(type === 'http' && typeof scheme.scheme === 'string' ? { httpScheme: scheme.scheme.toLowerCase() } : {}),
    ...(scopes.length ? { scopes } : {}),
  };
}

function sortedBindings(bindings: readonly OpenApiAuthSchemeBinding[]): OpenApiAuthSchemeBinding[] {
  const scopeKey = (binding: OpenApiAuthSchemeBinding): string => canonical(binding.scopes ?? []);
  return distinctByCanonical(bindings).sort((a, b) => compare(a.scheme, b.scheme) || compare(scopeKey(a), scopeKey(b)));
}

type SchemeMap = Readonly<Record<string, Record<string, unknown>>>;

function isCompatibleScheme(schemes: SchemeMap, name: string, authKind: ConnectorAuthKind): boolean {
  return Object.hasOwn(schemes, name) && schemeAuthKind(schemes[name]) === authKind;
}

function operationAuth(security: unknown, schemes: SchemeMap, authKind: ConnectorAuthKind): { readonly mode?: OpenApiAuthMode; readonly authSchemes: readonly OpenApiAuthSchemeBinding[] } | undefined {
  if (!Array.isArray(security)) {
    const inherited = Object.keys(schemes).filter(name => isCompatibleScheme(schemes, name, authKind));
    return { authSchemes: sortedBindings(inherited.map(name => schemeBinding(name, schemes[name]!, []))) };
  }
  if (!security.length) return { mode: 'none', authSchemes: [] };
  const satisfiable = security.filter(isObject).filter(requirement => {
    const names = Object.keys(requirement);
    return names.length <= 1 && names.every(name => isCompatibleScheme(schemes, name, authKind));
  });
  if (!satisfiable.length) return undefined;
  const credentialed = satisfiable.filter(requirement => Object.keys(requirement).length === 1);
  if (!credentialed.length) return { mode: 'none', authSchemes: [] };
  const authSchemes = sortedBindings(credentialed.map(requirement => {
    const name = Object.keys(requirement)[0]!;
    return schemeBinding(name, schemes[name]!, requirement[name]);
  }));
  return { mode: credentialed.length < satisfiable.length ? 'optional' : 'required', authSchemes };
}

function inferAuthKind(doc: Record<string, unknown>, operations: readonly RawOperation[], gen: GenerationContext): ConnectorAuthKind | undefined {
  const schemes = gen.securitySchemes;
  if (doc.security !== undefined && !Array.isArray(doc.security)) warn(gen, 'root security must be an array; ignored');
  let names: string[];
  let candidates: string[];
  if (gen.declaresSecurity) {
    const referenced = new Set<string>();
    const single = new Set<string>();
    for (const raw of operations) {
      const effective = effectiveSecurity(raw, gen);
      if (effective !== undefined && !Array.isArray(effective)) warn(gen, `${raw.method.toUpperCase()} ${raw.path}: security must be an array; ignored`);
      if (!Array.isArray(effective)) continue;
      for (const requirement of effective.filter(isObject)) {
        const keys = Object.keys(requirement);
        for (const key of keys) referenced.add(key);
        if (keys.length === 1) single.add(keys[0]!);
      }
    }
    names = [...referenced].sort(compare);
    for (const name of names) if (!Object.hasOwn(schemes, name)) warn(gen, `security requirement references undeclared scheme "${name}"`);
    candidates = [...single].sort(compare);
  } else {
    names = Object.keys(schemes).sort(compare);
    candidates = names;
  }
  for (const name of names) {
    const scheme = Object.hasOwn(schemes, name) ? schemes[name] : undefined;
    if (!scheme || typeof scheme.type !== 'string' || schemeAuthKind(scheme)) continue;
    if (scheme.type === 'apiKey') warn(gen, `security scheme "${name}" places its API key in ${JSON.stringify(scheme.in)}; cookie-based API key security schemes are not supported`);
    else warn(gen, `security scheme "${name}" of type "${scheme.type}" is not supported`);
  }
  const kinds = new Set<ConnectorAuthKind>();
  for (const name of candidates) {
    const kind = Object.hasOwn(schemes, name) ? schemeAuthKind(schemes[name]) : undefined;
    if (kind) kinds.add(kind);
  }
  return kinds.has('oauth2') ? 'oauth2' : kinds.has('api_key') ? 'api_key' : undefined;
}

function resolveOptions(options: unknown, title: string): { slug: string; prefix: string; authKind?: ConnectorAuthKind; maxTools: number } {
  if (options !== undefined && !isObject(options)) throw new OpenApiPackError('Options must be an object');
  const opts = (options ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(opts)) if (!['prefix', 'slug', 'authKind', 'maxTools'].includes(key)) throw new OpenApiPackError(`Unknown option "${key}"`);
  let slug: string;
  if (opts.slug !== undefined) {
    if (typeof opts.slug !== 'string' || !SLUG_RE.test(opts.slug)) throw new OpenApiPackError('slug must match ^[a-z][a-z0-9-]{1,62}$');
    slug = opts.slug;
  } else {
    const derived = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '');
    slug = SLUG_RE.test(derived) ? derived : 'openapi-connector';
  }
  let prefix: string;
  if (opts.prefix !== undefined) {
    if (typeof opts.prefix !== 'string' || !PREFIX_RE.test(opts.prefix)) throw new OpenApiPackError('prefix must match ^[a-z][a-z0-9_]{0,31}$');
    prefix = opts.prefix;
  } else {
    prefix = slug.replace(/-/g, '_').slice(0, 32).replace(/_+$/, '');
  }
  if (opts.authKind !== undefined && !OPENAPI_AUTH_KINDS.includes(opts.authKind as ConnectorAuthKind)) {
    throw new OpenApiPackError(`authKind must be one of ${OPENAPI_AUTH_KINDS.join(', ')}`);
  }
  let maxTools = OPENAPI_MAX_OPERATIONS;
  if (opts.maxTools !== undefined) {
    if (!Number.isSafeInteger(opts.maxTools) || (opts.maxTools as number) < 1 || (opts.maxTools as number) > OPENAPI_MAX_OPERATIONS) {
      throw new OpenApiPackError(`maxTools must be an integer between 1 and ${OPENAPI_MAX_OPERATIONS}`);
    }
    maxTools = opts.maxTools as number;
  }
  return { slug, prefix, ...(opts.authKind !== undefined ? { authKind: opts.authKind as ConnectorAuthKind } : {}), maxTools };
}

function suffixName(name: string, suffix: string): string {
  return `${name.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length).replace(/_+$/, '')}${suffix}`;
}

export function generateConnectPackFromOpenApi(input: unknown, options?: OpenApiPackOptions): OpenApiPackResult {
  const doc = typeof input === 'string' ? parseOpenApiDocument(input) : input;
  assertSafeKeys(doc);
  if (!isObject(doc)) throw new OpenApiPackError('OpenAPI document must be an object');
  let encoded: string;
  try {
    encoded = JSON.stringify(doc);
  } catch {
    throw new OpenApiPackError('OpenAPI document must be JSON-serializable');
  }
  if (byteLength(encoded) > OPENAPI_MAX_INPUT_BYTES) throw new OpenApiPackError(`OpenAPI document exceeds ${OPENAPI_MAX_INPUT_BYTES} bytes`);
  const findings = scanRawSecrets(doc);
  if (findings.length) {
    throw new OpenApiPackError(`OpenAPI document rejected: ${findings.slice(0, 5).map(finding => `${finding.message} at ${finding.path}`).join('; ')}`);
  }
  if (typeof doc.openapi !== 'string' || !/^3\.[01]\.\d+$/.test(doc.openapi)) throw new OpenApiPackError('Unsupported OpenAPI version; expected an "openapi" string of 3.0.x or 3.1.x');
  const specVersion = doc.openapi;
  if (!isObject(doc.info) || typeof doc.info.title !== 'string' || !doc.info.title.trim()) throw new OpenApiPackError('info.title is required');
  const title = clip(doc.info.title.trim(), MAX_TITLE_LENGTH);
  assertLocalRefs(doc);
  const resolved = resolveOptions(options, title);
  const warnings: string[] = [];
  const baseUrl = resolveBaseUrl(doc, warnings);
  if (doc.paths !== undefined && !isObject(doc.paths)) throw new OpenApiPackError('paths must be an object');
  const paths = (doc.paths ?? {}) as Record<string, unknown>;
  const skippedOperations: OpenApiSkippedOperation[] = [];
  const operations: RawOperation[] = [];
  for (const path of Object.keys(paths).sort(compare)) {
    if (path.startsWith('x-')) continue;
    const item = paths[path];
    if (!isObject(item)) throw new OpenApiPackError(`paths["${clip(path, 200)}"] must be an object`);
    if (Object.hasOwn(item, '$ref')) {
      skippedOperations.push({ method: '*', path, reason: 'path item $ref is not supported' });
      continue;
    }
    for (const method of METHODS) {
      if (!Object.hasOwn(item, method)) continue;
      const operation = item[method];
      if (!isObject(operation)) throw new OpenApiPackError(`paths["${clip(path, 200)}"].${method} must be an object`);
      operations.push({ path, method, operation, item });
    }
  }
  if (operations.length > OPENAPI_MAX_OPERATIONS) throw new OpenApiPackError(`OpenAPI document declares ${operations.length} operations; the maximum is ${OPENAPI_MAX_OPERATIONS}`);
  if (!operations.length) throw new OpenApiPackError('OpenAPI document declares no operations');
  const gen: GenerationContext = {
    doc,
    warnings,
    ...(baseUrl ? { baseUrl } : {}),
    expanded: { nodes: 0 },
    securitySchemes: resolveSecuritySchemes(doc, warnings),
    declaresSecurity: documentDeclaresSecurity(doc, operations),
  };
  const skip = (raw: RawOperation, reason: string): void => {
    const operationId = typeof raw.operation.operationId === 'string' && raw.operation.operationId.trim() ? raw.operation.operationId.trim() : undefined;
    skippedOperations.push({ method: raw.method.toUpperCase(), path: raw.path, ...(operationId ? { operationId } : {}), reason });
  };
  const converted: { raw: RawOperation; operation: BuiltOperation }[] = [];
  for (const raw of operations) {
    try {
      if (!raw.path.startsWith('/')) throw new SkipOperation('path must start with "/"');
      converted.push({ raw, operation: buildOperation(raw, gen) });
    } catch (error) {
      if (!(error instanceof SkipOperation)) throw error;
      skip(raw, error.message);
    }
  }
  const inferred = inferAuthKind(doc, converted.map(entry => entry.raw), gen);
  const authKind = resolved.authKind ?? inferred ?? 'api_key';
  const built: BuiltOperation[] = [];
  for (const entry of converted) {
    const auth = operationAuth(effectiveSecurity(entry.raw, gen), gen.securitySchemes, authKind);
    if (!auth) skip(entry.raw, `operation security requirements are incompatible with pack authKind "${authKind}"`);
    else built.push({ ...entry.operation, http: { ...entry.operation.http, ...(auth.mode ? { auth: auth.mode } : {}), ...(auth.mode !== 'none' && auth.authSchemes.length ? { authSchemes: auth.authSchemes } : {}) } });
  }
  if (!built.length) throw new OpenApiPackError(`No operations could be converted (${skippedOperations.length} skipped: ${skippedOperations.slice(0, 3).map(entry => `${entry.method} ${entry.path}: ${entry.reason}`).join('; ')})`);
  if (built.length > resolved.maxTools) throw new OpenApiPackError(`OpenAPI document produces ${built.length} tools; the limit is ${resolved.maxTools}`);
  if (!resolved.authKind && !inferred) warn(gen, 'no supported security scheme found; authKind defaulted to api_key');
  let packNodes = 0;
  const used = new Set<string>();
  const tools: OpenApiConnectorTool[] = built.map(operation => {
    const full = `${resolved.prefix}_${operation.baseName}`;
    const base = full.length > MAX_TOOL_NAME_LENGTH ? suffixName(full, `_${sha256Hex(full).slice(0, 8)}`) : full;
    let name = base;
    for (let n = 2; used.has(name); n++) name = suffixName(base, `_${n}`);
    if (name !== base) warn(gen, `tool name collision for "${base}" resolved as "${name}"`);
    used.add(name);
    const { baseName: _baseName, ...rest } = operation;
    packNodes += countJsonNodes(rest) + 2;
    if (packNodes > MAX_EXPANDED_PACK_NODES) throw nodeBudgetError(packNodes);
    const schemaHash = computeToolDigest({ name, description: rest.description, inputSchema: rest.inputSchema, outputSchema: rest.outputSchema, annotations: rest.annotations });
    return { name, ...rest, schemaHash };
  });
  tools.sort((a, b) => compare(a.name, b.name));
  const description = `${title} tools generated from OpenAPI ${specVersion}.`;
  const core: Omit<OpenApiConnectorPack, 'packDigest'> = {
    schema: OPENAPI_PACK_SCHEMA,
    slug: resolved.slug,
    name: title,
    category: 'operations',
    authKind,
    description,
    supportsPolling: false,
    specVersion,
    ...(baseUrl ? { baseUrl } : {}),
    tools,
  };
  const packDigest = `sha256:${sha256Hex(canonicalizeConnectJson({ algorithm: OPENAPI_PACK_DIGEST_ALGORITHM, ...core }))}`;
  const pack: OpenApiConnectorPack = { ...core, packDigest };
  const packFindings = scanRawSecrets(pack);
  if (packFindings.length) throw new OpenApiPackError(`Generated pack rejected: ${packFindings.slice(0, 5).map(finding => `${finding.message} at ${finding.path}`).join('; ')}`);
  const report: OpenApiGenerationReport = {
    specVersion,
    title,
    ...(baseUrl ? { baseUrl } : {}),
    authKind,
    totalOperations: operations.length,
    generatedTools: tools.length,
    skippedOperations,
    warnings,
    packDigest,
  };
  return { pack, report };
}

export function toPinnedConnectToolDescriptors(pack: Pick<OpenApiConnectorPack, 'tools'>): PinnedConnectToolDescriptor[] {
  return pack.tools.map(tool => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: structuredClone(tool.inputSchema),
    outputSchema: structuredClone(tool.outputSchema),
    annotations: { ...tool.annotations },
    schemaHash: tool.schemaHash,
  }));
}
