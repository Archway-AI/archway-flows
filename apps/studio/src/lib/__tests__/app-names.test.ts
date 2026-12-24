import { describe, expect, it } from 'vitest';
import { appName, categoryName } from '../app-names';
import { listAllStudioTemplates } from '../standalone-catalog';

describe('names in the template list', () => {
  const templates = listAllStudioTemplates();

  it('has a written name for every app a template uses', () => {
    const slugs = [...new Set(templates.flatMap(template => template.apps))];
    expect(slugs.filter(slug => appName(slug) === slug)).toEqual([]);
    expect(appName('helpdesk')).toBe('Help Desk');
  });

  it('lists each category once, whichever way its source writes it', () => {
    expect(categoryName('commerce')).toBe(categoryName('Commerce'));
    expect(categoryName('Helpdesk')).toBe('Help Desk');
    expect(categoryName('crm')).toBe('CRM');
    expect(categoryName('Estate')).toBe('Several apps');
  });

  it('describes amounts as money', () => {
    expect(templates.filter(template => /\bcents\b/i.test(template.description ?? ''))).toEqual([]);
  });
});
