export function ensureBrowserBuffer(): void {
  if (typeof globalThis.Buffer === 'undefined') {
    Object.defineProperty(globalThis, 'Buffer', {
      configurable: true,
      writable: true,
      value: { byteLength: (value: string) => new TextEncoder().encode(value).byteLength },
    });
  }
}
