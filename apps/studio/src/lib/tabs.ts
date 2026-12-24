import type { KeyboardEvent } from 'react';

export function nextTabIndex(current: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (current + 1 + count) % count;
  if (key === 'ArrowLeft') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export function handleTablistKeyDown<T extends string>(
  event: KeyboardEvent<HTMLElement>,
  tabs: readonly T[],
  current: T,
  onSelect: (tab: T) => void,
): void {
  const next = nextTabIndex(Math.max(tabs.indexOf(current), 0), event.key, tabs.length);
  if (next === null) return;
  event.preventDefault();
  onSelect(tabs[next]!);
  event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
}
