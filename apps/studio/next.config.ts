import type { NextConfig } from 'next';
import path from 'node:path';

const config: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  transpilePackages: ['@archwayai/flows-config', '@archwayai/flows-extensions'],
  turbopack: { resolveAlias: { '@archwayai/flows-extensions/console-auth': '../../packages/extensions/src/console-auth.ts', '@archwayai/flows-extensions/openapi-pack': '../../packages/extensions/src/connectors/openapi-pack.ts', '@archwayai/flows-config': '../../packages/config/src/index.ts', '@archwayai/flows-extensions': '../../packages/extensions/src/browser.ts', 'node:crypto': { browser: './src/lib/browser-shims/node-crypto.ts' } } },
  webpack(config, { isServer, webpack }) {
    config.resolve.extensionAlias = { ...(config.resolve.extensionAlias ?? {}), '.js': ['.ts', '.js'] };
    config.resolve.alias['@archwayai/flows-extensions/console-auth$'] = path.resolve(process.cwd(), '../../packages/extensions/src/console-auth.ts');
    config.resolve.alias['@archwayai/flows-extensions/openapi-pack$'] = path.resolve(process.cwd(), '../../packages/extensions/src/connectors/openapi-pack.ts');
    config.resolve.alias['@archwayai/flows-config'] = path.resolve(process.cwd(), '../../packages/config/src/index.ts');
    config.resolve.alias['@archwayai/flows-extensions$'] = path.resolve(process.cwd(), '../../packages/extensions/src/browser.ts');
    if (!isServer) {
      const shim = path.resolve(process.cwd(), 'src/lib/browser-shims/node-crypto.ts');
      config.plugins.push(new webpack.NormalModuleReplacementPlugin(/^node:crypto$/, shim));
      config.resolve.alias['node:crypto'] = shim;
      config.resolve.alias.crypto = shim;
    }
    return config;
  },
};
export default config;
