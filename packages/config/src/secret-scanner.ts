import { hasLoneSurrogate } from './canonical-json.js';

export const SECRET_REF_RE = /^(?:env|custody|connect|vault|secret):[A-Za-z0-9._:/-]{1,220}$/;
const SECRET = /(?:(?:sk|pk|rk)_(?:live|test)_|sk-|(?:aw|al)_(?:live|test)_|arch_sk_|shp(?:at|ca|ss)_|klaviyo_|whsec_|war_v1\.|mcp_|ctk_|xox[baprs]-|gh[pousr]_|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}\b|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAuthorization\s*:\s*(?:Bearer|Basic)\s+\S+)/i;
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
export interface SecretFinding { readonly path: string; readonly message: string }
export function scanRawSecrets(input: unknown): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<object>();
  let count = 0;
  const visit = (value: unknown, path: string, depth: number): void => {
    if (++count > 100_000 || depth > 64) { findings.push({ path, message: 'Document exceeds structural limits' }); return; }
    if (typeof value === 'string') {
      if (hasLoneSurrogate(value)) findings.push({ path, message: 'Lone surrogate is forbidden' });
      if (SECRET.test(value)) findings.push({ path, message: 'Raw credential is forbidden' });
    } else if (value && typeof value === 'object') {
      if (seen.has(value)) { findings.push({ path, message: 'Cyclic document' }); return; }
      seen.add(value);
      const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
      if (!Array.isArray(value) && entries.length === 1 && entries[0]?.[0] === '$secretRef') {
        const descriptor = entries[0][1];
        if (!('value' in descriptor) || typeof descriptor.value !== 'string' || !SECRET_REF_RE.test(descriptor.value)) findings.push({ path, message: 'Invalid secret reference' });
      } else for (const [key, descriptor] of entries) {
        if (Array.isArray(value) && key === 'length') continue;
        const child = `${path}.${key}`;
        if (forbidden.has(key) || hasLoneSurrogate(key)) findings.push({ path: child, message: 'Forbidden property name' });
        if (SECRET.test(key)) findings.push({ path: child, message: 'Raw credential is forbidden' });
        if (!('value' in descriptor)) findings.push({ path: child, message: 'Accessors are forbidden' });
        else if (!(key === 'type' && descriptor.value === 'mcp_tool')) visit(descriptor.value, child, depth + 1);
      }
      seen.delete(value);
    }
  };
  visit(input, '$', 0);
  return findings;
}
