import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ScheduleFields } from '../../components/ScheduleFields';

it('shows the saved schedule and edits only the time on a weekly start', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const change = vi.fn();
  try {
    await act(() => root.render(<ScheduleFields cron="0 9 * * 1" disabled={false} onChange={change} />));
    const input = host.querySelector<HTMLInputElement>('input[type=time]')!;
    expect(input.value).toBe('09:00');
    expect(host.textContent).toContain('Monday');
    expect(change).not.toHaveBeenCalled();
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '14:32');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(change).toHaveBeenCalledWith('32 14 * * 1');
    await act(() => root.render(<ScheduleFields cron="09:00" invalid disabled={false} onChange={change} />));
    const day = host.querySelector<HTMLButtonElement>('button[role="combobox"]');
    expect(day?.textContent).toContain('Monday');
    expect(day?.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[type=time]')?.value).toBe('09:00');
    expect(host.querySelector<HTMLInputElement>('input[type=time]')?.disabled).toBe(true);
    await act(() => root.render(<ScheduleFields cron="*/15 * * * 1-5" disabled={false} onChange={change} />));
    expect(host.querySelector('input')).toBeNull();
    expect(host.textContent).toContain('*/15 * * * 1-5');
    expect(change).toHaveBeenCalledTimes(1);
    await act(() => root.render(<ScheduleFields cron="09:00" invalid disabled={false} onChange={change} />));
    expect(host.textContent).toContain("Day");
    expect(host.textContent).toContain("Time");
    expect(host.querySelectorAll("input:disabled")).toHaveLength(2);
    expect(change).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
});
