import { hasLoneSurrogate } from './canonical-json.js';

export const SECRET_REF_RE = /^(?:env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;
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
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/,
  /(?:https?|postgres(?:ql)?):\/\/[^/\s:@?#]+:[^/\s@?#]+@/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+\S{8,}/i,
];
const isSensitiveKey = (key: string): boolean => {
  const norm = key.replace(/[-_]/g, '').toLowerCase();
  if (norm === 'webhooksecretref' || norm === 'secretref' || norm === '$secretref') return false;
  return (
    norm === 'authorization' || norm.endsWith('authorization') ||
    norm === 'cookie' || norm === 'setcookie' ||
    norm === 'passwd' || norm.endsWith('passwd') ||
    norm === 'password' || norm.endsWith('password') ||
    norm === 'passphrase' || norm.endsWith('passphrase') ||
    norm === 'secret' || norm.endsWith('secret') ||
    norm === 'token' || norm.endsWith('token') ||
    norm === 'apikey' || norm.endsWith('apikey') ||
    norm === 'privatekey' || norm.endsWith('privatekey')
  );
};
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const hasSecret = (value: string): boolean => secrets.some(pattern => pattern.test(value));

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
export function scanRawSecrets(input: unknown): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<object>(); let count = 0;
  const visit = (value: unknown, path: string, depth: number, sensitiveValue = false): void => {
    if (++count > 100_000 || depth > 64) { findings.push({ path, message: 'Document exceeds structural limits' }); return; }
    if (typeof value === 'string') {
      if (hasLoneSurrogate(value)) findings.push({ path, message: 'Lone surrogate is forbidden' });
      if (sensitiveValue || hasSecret(value)) findings.push({ path, message: 'Raw credential is forbidden' });
    } else if (value && typeof value === 'object') {
      if (seen.has(value)) { findings.push({ path, message: 'Cyclic document' }); return; }
      seen.add(value);
      const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
      if (!Array.isArray(value) && entries.length === 1 && entries[0]?.[0] === '$secretRef') {
        const descriptor = entries[0][1];
        if (!('value' in descriptor) || typeof descriptor.value !== 'string' || !SECRET_REF_RE.test(descriptor.value) || hasSecret(descriptor.value) || hasSecret(descriptor.value.slice(descriptor.value.indexOf(':') + 1))) findings.push({ path, message: 'Invalid secret reference' });
      } else if (!Array.isArray(value) && entries.length === 1 && entries[0]?.[0] === '$expr' && 'value' in entries[0][1] && typeof entries[0][1].value === 'string') {
        const expression = entries[0][1].value;
        const folded = foldExpression(expression);
        if ((sensitiveValue && (folded.value !== null || folded.constants.length > 0)) || hasSecret(expression) || folded.constants.some(hasSecret)) findings.push({ path, message: 'Raw credential is forbidden' });
        if (hasLoneSurrogate(expression)) findings.push({ path, message: 'Lone surrogate is forbidden' });
      } else for (const [key, descriptor] of entries) {
        if (Array.isArray(value) && key === 'length') continue;
        const secretKey = hasSecret(key);
        const child = `${path}.${secretKey ? '[REDACTED_KEY]' : key}`;
        if (forbidden.has(key) || hasLoneSurrogate(key)) findings.push({ path: child, message: 'Forbidden property name' });
        if (secretKey) findings.push({ path: child, message: 'Raw credential is forbidden' });
        if (!('value' in descriptor)) findings.push({ path: child, message: 'Accessors are forbidden' });
        else visit(descriptor.value, child, depth + 1, Array.isArray(value) ? sensitiveValue : isSensitiveKey(key));
      }
      seen.delete(value);
    }
  };
  visit(input, '$', 0);
  return findings;
}
