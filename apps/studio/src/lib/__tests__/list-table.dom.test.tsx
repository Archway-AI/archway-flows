import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { DataTable } from '@archwayai/ui/ui';

it('keeps explicit table roles when phone rows use grid', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(() => root.render(<DataTable label="List" rows={['One']} rowId={s => s}
    columns={[{ id: 'name', label: 'Name', phone: 'primary', cell: s => s }]} />));
  for (const [role, count] of Object.entries({ table: 1, rowgroup: 2, row: 2, columnheader: 1, cell: 1 })) {
    expect(host.querySelectorAll(`[role="${role}"]`)).toHaveLength(count);
  }
  await act(() => root.unmount());
});
