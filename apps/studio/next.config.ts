import type { NextConfig } from 'next';
import path from 'node:path';

const config: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@archwayai/flows-config', '@archwayai/flows-extensions'],
  turbopack: { resolveAlias: { 'node:crypto': { browser: './src/lib/browser-shims/node-crypto.ts' } } },
  webpack(config, { isServer }) {
    if (!isServer) {
      const shim = path.resolve(process.cwd(), 'src/lib/browser-shims/node-crypto.ts');
      config.resolve.alias['node:crypto'] = shim;
      config.resolve.alias.crypto = shim;
    }
    return config;
  },
};
export default config;
