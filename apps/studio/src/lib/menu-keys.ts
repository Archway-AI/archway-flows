import type { KeyboardEvent } from 'react';

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

export function menuItems(root: ParentNode | null): HTMLElement[] {
  return root ? Array.from(root.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) : [];
}

export function focusFirstMenuItem(root: ParentNode | null): void {
  menuItems(root)[0]?.focus();
}

export function nextMenuIndex(key: string, current: number, count: number): number | null {
  if (count === 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % count;
  if (key === 'ArrowUp') return current <= 0 ? count - 1 : current - 1;
  return null;
}

export function handleMenuKeyDown(
  event: KeyboardEvent<HTMLElement>,
  options: { open: boolean; root: ParentNode | null; close: () => void; restoreFocus: () => void },
): void {
  if (!options.open) return;
  if (event.key === 'Escape') {
    event.stopPropagation();
    event.preventDefault();
    options.close();
    options.restoreFocus();
    return;
  }
  const items = menuItems(options.root);
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = nextMenuIndex(event.key, current, items.length);
  if (next === null) return;
  event.preventDefault();
  items[next]?.focus();
}

export function handlePanelEscape(event: KeyboardEvent<HTMLElement>, onClose: () => void): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const target = event.target as HTMLElement | null;
  if (!target || !event.currentTarget.contains(target)) return;
  if (target.closest('[role="menu"], [role="listbox"], [role="dialog"]')) return;
  event.stopPropagation();
  onClose();
}
