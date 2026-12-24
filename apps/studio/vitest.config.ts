import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  resolve: {
    alias: [
      { find: '@archwayai/flows-extensions/console-auth', replacement: fileURLToPath(new URL('../../packages/extensions/src/console-auth.ts', import.meta.url)) },
      { find: '@archwayai/flows-extensions/openapi-pack', replacement: fileURLToPath(new URL('../../packages/extensions/src/connectors/openapi-pack.ts', import.meta.url)) },
      { find: '@archwayai/flows-config', replacement: fileURLToPath(new URL('../../packages/config/src/index.ts', import.meta.url)) },
      { find: '@archwayai/flows-extensions', replacement: fileURLToPath(new URL('../../packages/extensions/src/browser.ts', import.meta.url)) },
    ],
  },
  test: { environment: 'node' },
});
