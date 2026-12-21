import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
export default defineConfig({ resolve: { alias: { '@archwayai/flows-config': fileURLToPath(new URL('../../packages/config/src/index.ts', import.meta.url)), '@archwayai/flows-extensions': fileURLToPath(new URL('../../packages/extensions/src/browser.ts', import.meta.url)) } }, test: { environment: 'node' } });
