// Paired release check. Run against trusted, built checkouts only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEstateExtensionRegistry } from '../packages/extensions/dist/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const crm = resolve(process.env.ARCHWAY_CRM_DIR || join(root, '../archway-crm'));
const helpdesk = resolve(process.env.ARCHWAY_HELPDESK_DIR || join(root, '../archway-helpdesk'));
const providers = createEstateExtensionRegistry('providers');
for (const slug of ['crm', 'helpdesk']) {
  const source = readFileSync(join(root, 'packages/extensions/src/manifests', slug + '.manifest.json'));
  assert.deepEqual(providers.getManifest(slug), JSON.parse(source), 'Rebuild Flows extensions for ' + slug);
}

function run(cwd, ...args) {
  execFileSync(process.execPath, args, {
    cwd, stdio: 'inherit', env: { ...process.env, ARCHWAY_FLOWS_DIR: root, CRM_REQUIRE_FLOWS: '1' },
  });
}
run(crm, 'scripts/verify-estate-contracts.mjs');
run(helpdesk, '--test', 'packages/connectors/flows/test/contracts.test.ts');
console.log('Paired Estate contract checks passed.');
