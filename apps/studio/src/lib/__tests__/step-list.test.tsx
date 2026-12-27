import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { StepList } from '../../components/StepList';
import type { StudioFlow } from '../types';

it('shows each route and destination in the compact editor without turning the end marker into a step', () => {
  const flow: StudioFlow = {
    schema: 'archway.flows.definition.v1', slug: 'review', title: 'Review',
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'check', type: 'branch', title: 'Large order?' }, { id: 'hold', type: 'approval', title: 'Ask first' }, { id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'check' }, { from: 'check', port: 'true', to: 'hold' }, { from: 'check', port: 'false', to: 'done' }],
  };
  const html = renderToStaticMarkup(<StepList flow={flow} onSelect={() => {}} />);
  expect(html).toContain('Yes → Ask first · No → Done');
  expect(html.match(/<button/g)).toHaveLength(3);
});

it('shows skipped and manual states without opening the canvas', () => {
  const flow: StudioFlow = {
    schema: 'archway.flows.definition.v1', slug: 'review', title: 'Review',
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'hold', type: 'connect_tool', runMode: 'draft' }, { id: 'post', type: 'connect_tool', runMode: 'manual' }],
    edges: [],
  };
  const html = renderToStaticMarkup(<StepList flow={flow} onSelect={() => {}} />);
  expect(html).toContain('Skipped');
  expect(html).toContain('Asks first');
});
