// Run with node --test tests/browser/editor.mjs against a local API-enabled Studio.
// Install Playwright with Chromium locally or point NODE_PATH at its node_modules directory.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { chromium } = createRequire(import.meta.url)('playwright');
const baseURL = process.env.STUDIO_URL || 'http://127.0.0.1:4102';
assert.equal(new URL(baseURL).hostname, '127.0.0.1');

const trigger = { id: 'start', type: 'form', title: 'Damaged item',
  fields: [{ name: 'ref', label: 'Order number', type: 'string', required: true }] };
const definition = {
  schema: 'archway.flows.definition.v1', slug: 'sample', title: 'Handle damage', trigger,
  tenant: { connectProfileSlug: 'default' },
  nodes: ['review', 'notify', 'followup'].map(id => ({ id, type: 'noop', title: id, runMode: 'off' })),
  edges: ['start', 'review', 'notify'].map((from, i) => ({ from, port: 'out', to: ['review', 'notify', 'followup'][i] })),
  pinData: { start: { ref: '123' } },
};

test('editor layout and actions', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  t.after(() => browser.close());
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ baseURL, viewport: { width, height: 844 } });
    page.setDefaultTimeout(4500);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(baseURL).origin) return route.abort();
      if (!url.pathname.startsWith('/api/flows/')) return route.continue();
      const json = url.pathname.endsWith('/flows/sample') ? { definition, loaded_version_id: 'v1' }
        : { flows: [], versions: [], runs: [], extensions: [], bindings: [], tools: [], events: [] };
      return route.fulfill({ json });
    });
    await t.test(`step states stay inside their rows at ${width}px`, async () => {
      // Exercise the phone-only list at full desktop width too, with real layout and styles.
      if (width === 1440) await page.addInitScript(() => {
        const match = window.matchMedia.bind(window);
        window.matchMedia = query => match(query === '(max-width: 48rem)' ? 'all' : query);
      });
      await page.goto('/flows/sample?mode=edit');
      const pills = page.locator('.studio-step-list .studio-step-state-pill');
      await pills.first().waitFor();
      await page.locator('.react-flow__node').first().waitFor({ state: 'attached' });
      assert.equal(await page.locator('.react-flow__node:visible').count(), 0);
      const boxes = await pills.evaluateAll(elements => elements.map(el => {
        const pill = el.getBoundingClientRect();
        const row = el.closest('li').getBoundingClientRect();
        return { pill: pill.toJSON(), row: row.toJSON() };
      }));
      assert.ok(boxes.length >= 2);
      for (const { pill, row } of boxes) {
        assert.ok(pill.width && pill.height && pill.left >= row.left && pill.right <= row.right &&
          pill.top >= row.top && pill.bottom <= row.bottom, JSON.stringify({ pill, row }));
      }
      await page.getByRole('button', { name: 'View Canvas' }).click();
      await page.locator('.react-flow__node:visible').first().waitFor();
      assert.equal(await page.locator('.studio-step-list').count(), 0);
    });
    for (const node of width === 390 ? ['start', 'review'] : []) {
      await t.test(`phone test data choices stay visible for ${node}`, async () => {
        await page.goto(`/flows/sample?mode=edit&node=${node}`);
        await page.getByRole('tab', { name: 'Output', exact: true }).click();
        const button = page.locator('.studio-test-data button[aria-haspopup=menu]:visible').first();
        await button.click();
        const sample = page.getByRole('menuitemradio', { name: 'Example event' });
        const custom = page.getByRole('menuitem', { name: 'Use custom data' });
        for (const item of [sample, custom]) {
          assert.ok(await item.evaluate(el => {
            const box = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          }), 'Menu item is covered or clipped');
        }
        const measure = item => item.evaluate(el => ({
          fontSize: getComputedStyle(el).fontSize,
          height: el.getBoundingClientRect().height,
        }));
        assert.deepEqual(await measure(sample), await measure(custom));
        await sample.click();
        await button.click();
        await custom.click();
        await page.getByRole('heading', { name: 'Test with custom input' }).waitFor();
      });
    }
    if (width === 1440) await t.test('template filters fit without horizontal scrolling', async () => {
      await page.goto('/templates');
      const chips = page.getByRole('group', { name: 'Purpose' });
      await chips.getByRole('button').last().waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await chips.evaluate(el => el.scrollWidth <= el.clientWidth));
    });
    await page.close();
  }
});
