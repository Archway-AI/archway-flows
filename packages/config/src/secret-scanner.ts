import { hasLoneSurrogate } from './canonical-json.js';

export const SECRET_REF_RE = /^(?:env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;
export const ALLOWED_SECRET_PREFIXES: ReadonlySet<string> = new Set([
  'Bearer ', 'Basic ', 'Token ', 'Bot ', 'ApiKey ', 'SSWS ',
]);
const secrets = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-(?:proj-|svcacct-|ant-api\d*-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:aw|al)_(?:live|test)_[A-Za-z0-9_-]{16,}\b/, /\barch_sk_[A-Za-z0-9_-]{16,}\b/,
  /\bwar_v1\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/, /\bshp(?:at|ca|ss)_[A-Za-z0-9]{16,}\b/,
  /\bklaviyo_(?:(?:sk|pk|live|test)_[A-Za-z0-9]{16,}|[A-Za-z0-9]{24,})\b/,
  /\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/, /\bmcp_[A-Za-z0-9]{20,}\b/, /\bctk_[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/, /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, /\bAIza[0-9A-Za-z_-]{35}\b/,
  /(?:https?|postgres(?:ql)?):\/\/[^/\s:@?#]+:[^/\s@?#]+@/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
];
const hasAuthorizationSecret = (value: string): boolean => {
  if (/\bAuthorization\s*[:=]\s*(?:Bearer|Basic)\s+\S/i.test(value)) return true;
  for (const match of value.matchAll(/\b(?:Bearer|Basic)\s+([A-Za-z0-9_+/.=~-]+)/gi)) {
    const word = match[1] ?? '';
    let end = word.length;
    while (end > 0 && word[end - 1] === '.') end--;
    const token = word.slice(0, end);
    if (token.length < 8) continue;
    const plainWord = /^[A-Z]+$/.test(token) || /^[A-Za-z][a-z]+$/.test(token);
    if (token.length >= 24 || !plainWord) return true;
  }
  return false;
};
const isSensitiveKey = (key: string): boolean => {
  const norm = key.replace(/[-_]/g, '').toLowerCase();
  if (norm.endsWith('secretref')) return false;
  return (
    norm.endsWith('authorization') ||
    norm.endsWith('cookie') ||
    norm.endsWith('passwd') ||
    norm.endsWith('password') ||
    norm.endsWith('passphrase') ||
    norm.endsWith('secret') ||
    norm.endsWith('token') ||
    norm.endsWith('apikey') ||
    norm.endsWith('privatekey')
  );
};
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const hasJsonWebToken = (value: string): boolean => {
  for (const [run] of value.matchAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?=\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b)/g)) {
    if (/\beyJ[A-Za-z0-9_-]{6,}$/.test(run)) return true;
  }
  return false;
};
const hasSecret = (value: string): boolean =>
  hasAuthorizationSecret(value) || hasJsonWebToken(value) || secrets.some(pattern => pattern.test(value));
export const isValidSecretRef = (value: unknown): value is string =>
  typeof value === 'string' &&
  SECRET_REF_RE.test(value) &&
  !value.includes('..') &&
  !hasSecret(value) &&
  !hasSecret(value.slice(value.indexOf(':') + 1));

function foldExpression(source: string): { value: string | null; constants: string[] } {
  let pos = 0;
  let depth = 0;
  const constants: string[] = [];
  const space = () => { while (/\s/.test(source[pos] ?? '') && pos < source.length) pos++; };
  const recordRuns = (parts: (string | null)[]): void => {
    let run = '';
    for (const part of parts) {
      if (part !== null) run += part;
      else { if (run) constants.push(run); run = ''; }
    }
    if (run) constants.push(run);
  };
  const parse = (): string | null => {
    if (++depth > 64) { depth--; return null; }
    try {
      space();
      const terms: (string | null)[] = [atom()];
      space();
      while (source[pos] === '+') {
        pos++;
        terms.push(atom());
        space();
      }
      if (terms.length > 1) recordRuns(terms);
      const value = terms.every(term => term !== null) ? terms.join('') : null;
      if (value !== null) constants.push(value);
      return value;
    } finally {
      depth--;
    }
  };
  const atom = (): string | null => {
    if (++depth > 64) { depth--; return null; }
    try {
      space();
      const quote = source[pos];
      if (quote === "'" || quote === '"') {
        pos++; let value = '';
        while (pos < source.length && source[pos] !== quote) {
          const char = source[pos++]!;
          if (char !== '\\') { value += char; continue; }
          if (pos >= source.length) return null;
          const escaped = source[pos++]!;
          const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
          if (escaped === 'u' || escaped === 'x') {
            const size = escaped === 'u' ? 4 : 2; const hex = source.slice(pos, pos + size);
            if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex)) return null;
            value += String.fromCharCode(parseInt(hex, 16)); pos += size;
          } else value += simple[escaped] ?? escaped;
        }
        if (source[pos] !== quote) return null;
        pos++; constants.push(value); return value;
      }
      if (source[pos] === '(') { pos++; const value = parse(); space(); if (source[pos] !== ')') return null; pos++; return value; }
      const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(source.slice(pos));
      if (callMatch) {
        const fnName = callMatch[1];
        pos += callMatch[0].length;
        const parts: (string | null)[] = [];
        space();
        if (source[pos] !== ')') for (;;) {
          const before = pos; parts.push(parse()); space();
          if (pos === before) return null;
          if (source[pos] !== ',') break;
          pos++;
        }
        if (source[pos] !== ')') return null;
        pos++;
        if (fnName === 'concat') {
          recordRuns(parts);
          const value = parts.every(part => part !== null) ? parts.join('') : null;
          if (value !== null) constants.push(value);
          return value;
        }
        return null;
      }
      const token = /^[^\s,+()'"]+/.exec(source.slice(pos));
      if (token) pos += token[0].length;
      return null;
    } finally {
      depth--;
    }
  };
  const value = parse(); space();
  return { value: pos === source.length ? value : null, constants };
}

export interface SecretFinding { readonly path: string; readonly message: string }
type SecretScanLocation =
  | 'other'
  | 'graph'
  | 'config_resources'
  | 'config_flows'
  | 'trigger'
  | 'poll_source'
  | 'nodes'
  | 'node'
  | 'http_headers'
  | 'http_header';
export function scanRawSecrets(input: unknown): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<object>(); let count = 0;
  const visit = (value: unknown, path: string, depth: number, sensitiveValue = false, location: SecretScanLocation = 'graph'): void => {
    if (++count > 100_000 || depth > 64) { findings.push({ path, message: 'Document exceeds structural limits' }); return; }
    if (typeof value === 'string') {
      if (hasLoneSurrogate(value)) findings.push({ path, message: 'Lone surrogate is forbidden' });
      if (sensitiveValue || hasSecret(value)) findings.push({ path, message: 'Raw credential is forbidden' });
    } else if (value && typeof value === 'object') {
      if (seen.has(value)) { findings.push({ path, message: 'Cyclic document' }); return; }
      seen.add(value);
      const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
      const secretRefEntry = !Array.isArray(value) ? entries.find(([k]) => k === '$secretRef') : undefined;
      if (secretRefEntry) {
        const refDesc = secretRefEntry[1];
        const validRef = 'value' in refDesc && isValidSecretRef(refDesc.value);
        const prefixEntry = entries.length === 2 ? entries.find(([k]) => k === 'prefix') : undefined;
        const prefixed =
          location === 'http_header' &&
          entries.length === 2 &&
          prefixEntry !== undefined &&
          'value' in prefixEntry[1] &&
          typeof prefixEntry[1].value === 'string' &&
          ALLOWED_SECRET_PREFIXES.has(prefixEntry[1].value);
        if (!validRef || !(entries.length === 1 || prefixed)) {
          findings.push({ path, message: 'Invalid secret reference' });
        }
      } else if (!Array.isArray(value) && entries.length === 1 && entries[0]?.[0] === '$expr' && 'value' in entries[0][1] && typeof entries[0][1].value === 'string') {
        const expression = entries[0][1].value;
        const folded = foldExpression(expression);
        if ((sensitiveValue && (folded.value !== null || folded.constants.length > 0)) || hasSecret(expression) || folded.constants.some(hasSecret)) findings.push({ path, message: 'Raw credential is forbidden' });
        if (hasLoneSurrogate(expression)) findings.push({ path, message: 'Lone surrogate is forbidden' });
      } else {
        const ownStringField = (field: string): string | undefined => {
          if (Array.isArray(value)) return undefined;
          const found = entries.find(([k]) => k === field);
          return found && 'value' in found[1] && typeof found[1].value === 'string' ? found[1].value : undefined;
        };
        const kindTag =
          location === 'node' || location === 'trigger'
            ? ownStringField('type')
            : location === 'poll_source'
              ? ownStringField('kind')
              : undefined;
        for (const [key, descriptor] of entries) {
          if (Array.isArray(value) && key === 'length') continue;
          const secretKey = hasSecret(key);
          const child = `${path}.${secretKey ? '[REDACTED_KEY]' : key}`;
          if (forbidden.has(key) || hasLoneSurrogate(key)) findings.push({ path: child, message: 'Forbidden property name' });
          if (secretKey) findings.push({ path: child, message: 'Raw credential is forbidden' });
          if (!('value' in descriptor)) {
            findings.push({ path: child, message: 'Accessors are forbidden' });
          } else {
            let nextLoc: SecretScanLocation = 'other';
            if (Array.isArray(value)) {
              nextLoc = location === 'nodes' ? 'node' : location === 'config_flows' ? 'graph' : 'other';
            } else if (location === 'graph' && key === 'resources') {
              nextLoc = 'config_resources';
            } else if (location === 'config_resources' && key === 'flows') {
              nextLoc = 'config_flows';
            } else if (location === 'graph' && key === 'trigger') {
              nextLoc = 'trigger';
            } else if (location === 'trigger' && key === 'source' && kindTag === 'poll') {
              nextLoc = 'poll_source';
            } else if (location === 'graph' && key === 'nodes') {
              nextLoc = 'nodes';
            } else if (key === 'body' && kindTag === 'for_each') {
              nextLoc = Array.isArray(descriptor.value) ? 'nodes' : 'graph';
            } else if (key === 'definition' && kindTag === 'subflow') {
              nextLoc = 'graph';
            } else if ((location === 'node' || location === 'poll_source') && key === 'headers' && kindTag === 'http_request') {
              nextLoc = 'http_headers';
            } else if (location === 'http_headers') {
              nextLoc = 'http_header';
            }
            visit(descriptor.value, child, depth + 1, Array.isArray(value) ? sensitiveValue : isSensitiveKey(key), nextLoc);
          }
        }
      }
      seen.delete(value);
    }
  };
  visit(input, '$', 0, false, 'graph');
  return findings;
}
