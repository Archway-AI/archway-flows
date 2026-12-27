import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { LeaveDialog } from '../../components/LeaveDialog';

it('warns about unsaved work and marks Leave as destructive', () => {
  const html = renderToStaticMarkup(<LeaveDialog state={{ open: true, saving: false, error: '' }} onChoose={() => {}} />);
  expect(html).toContain('would lose your changes');
  expect(html).toMatch(/<button[^>]*bg-ds-danger[^>]*>Leave without saving<\/button>/);
});
