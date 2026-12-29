import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect } from 'vitest';
import { buildNodePalette, buildTop25ConnectorPaletteItems, searchPaletteItems } from '../palette';
import { NodePalette } from '../../components/NodePalette';

it('puts apps and frequent steps before more steps and finds approval by its visible name', () => {
  const items = buildNodePalette();
  const html = renderToStaticMarkup(<NodePalette items={items} onAdd={() => {}} onClose={() => {}} />);
  let previous = -1;
  for (const name of ['Apps', 'Flow', 'Check', 'Wait', 'Ask for approval', 'More steps']) {
    const index = html.indexOf(`>${name}<`);
    expect(index, name).toBeGreaterThan(previous);
    previous = index;
  }
  expect(searchPaletteItems(items, 'Ask for approval').some(row => row.item.type === 'approval')).toBe(true);
});

it('keeps unconnected providers in the full catalog and groups the available starts', () => {
  const items = [...buildNodePalette(), ...buildTop25ConnectorPaletteItems()];
  const html = renderToStaticMarkup(<NodePalette items={items} onAdd={() => {}} onClose={() => {}} />);
  expect(html).not.toContain('>Stripe<');
  expect(html).toContain('All apps and outside tools');
  expect(searchPaletteItems(items, 'Stripe').length).toBeGreaterThan(0);
  const starts = renderToStaticMarkup(<NodePalette replaceStart items={items.filter(item => item.category === 'Triggers')}
    onAdd={() => {}} onClose={() => {}} />);
  expect(starts).toContain('Search for a trigger');
  expect(starts).toContain('>App events<');
  expect(starts.indexOf('>App events<')).toBeGreaterThan(starts.indexOf('>Manual<'));
  expect(starts.indexOf('>Schedule<')).toBeGreaterThan(starts.indexOf('>App events<'));
});
