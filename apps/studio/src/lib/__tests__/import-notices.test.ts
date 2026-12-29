import { expect, it } from 'vitest';
import { importNotices } from '../import-flow';

it('omits only warnings already explained by the preview', () => {
  const warnings = ['N8N_UNSUPPORTED_NODE', 'N8N_CREDENTIALS_STRIPPED', 'N8N_SECRET_REDACTED', 'UNKNOWN']
    .map(code => ({ code, message: code }));
  expect(importNotices(warnings, { replacements: true, accounts: true })).toEqual(warnings.slice(2));
  expect(importNotices(warnings, { replacements: false, accounts: false })).toEqual(warnings);
});
