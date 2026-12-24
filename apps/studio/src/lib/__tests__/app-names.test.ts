import { describe, expect, it } from 'vitest';
import { appName, purposeName } from '../app-names';
import { listAllStudioTemplates } from '../standalone-catalog';

describe('names in the template list', () => {
  const templates = listAllStudioTemplates();

  it('has a written name for every app a template uses', () => {
    const slugs = [...new Set(templates.flatMap(template => template.apps))];
    expect(slugs.filter(slug => appName(slug) === slug)).toEqual([]);
    expect(appName('helpdesk')).toBe('Help Desk');
  });

  it('has a purpose for every template', () => {
    expect(templates.filter(template => purposeName(template.category) === 'Other').map(template => template.slug)).toEqual([]);
    expect(purposeName('Helpdesk')).toBe(purposeName('support'));
  });

  it('describes every template without technical words or long dashes', () => {
    const technical = /\b(cents|basis points|bps|webhooks?|sku|cfr|lane|cryptographic|warrant|deterministic|idempotent|provision\w*|schema|payload|action ledger|flow)\b|\u2014/i;
    const said = templates.filter(template => technical.test(`${template.title} ${template.description}`));
    expect(said.map(template => template.slug)).toEqual([]);
  });
});
