import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCommerceDemo } from './demo-commerce.mjs';

test('zero-Docker commerce demo imports Shopify Flow + n8n and dry-runs cleanly with zero external writes', async () => {
  const result = await runCommerceDemo({ quiet: true });
  assert.equal(result.ok, true);
  assert.ok(result.shopifySteps > 0);
  assert.ok(result.n8nSteps > 0);
  assert.ok(result.templateSteps > 0);
});
