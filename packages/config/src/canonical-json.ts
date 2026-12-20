import { createHash } from 'node:crypto';

export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const n = value.charCodeAt(i);
    if (n >= 0xd800 && n <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    } else if (n >= 0xdc00 && n <= 0xdfff) return true;
  }
  return false;
}

export function canonicalizeJson(input: unknown): string {
  const active = new Set<object>();
  let count = 0;
  const encode = (value: unknown, depth: number): string => {
    if (++count > 100_000 || depth > 64) throw new Error('JSON exceeds structural limits');
    if (value === null || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'string') {
      if (hasLoneSurrogate(value)) throw new Error('JSON contains a lone surrogate');
      return JSON.stringify(value);
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error('Invalid JSON number');
      return JSON.stringify(value);
    }
    if (typeof value !== 'object') throw new Error('Value is not JSON');
    if (active.has(value)) throw new Error('Cyclic JSON');
    const proto: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new Error('Non-plain object');
    active.add(value);
    let result: string;
    if (Array.isArray(value)) {
      const values: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !('value' in descriptor)) throw new Error('Array holes and accessors are forbidden');
        values.push(encode(descriptor.value, depth + 1));
      }
      if (Reflect.ownKeys(value).some(k => k !== 'length' && (typeof k !== 'string' || !/^(0|[1-9]\d*)$/.test(k) || Number(k) >= value.length))) throw new Error('Invalid array property');
      result = `[${values.join(',')}]`;
    } else {
      const keys = Reflect.ownKeys(value);
      if (keys.some(k => typeof k !== 'string')) throw new Error('Symbol keys are forbidden');
      const strings = keys.filter((k): k is string => typeof k === 'string').sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      result = `{${strings.map(key => {
        if (hasLoneSurrogate(key)) throw new Error('JSON contains a lone surrogate');
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new Error('Non-enumerable properties and accessors are forbidden');
        return `${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`;
      }).join(',')}}`;
    }
    active.delete(value);
    return result;
  };
  const result = encode(input, 0);
  if (Buffer.byteLength(result, 'utf8') > 16 * 1024 * 1024) throw new Error('JSON exceeds byte limit');
  return result;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
export function canonicalDigest(domain: string, value: unknown): string {
  return createHash('sha256').update(domain, 'utf8').update('\0').update(canonicalizeJson(value), 'utf8').digest('hex');
}
