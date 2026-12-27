import { currencyPlaces, decimalAmount } from './money';
import { stepName } from './run-words';

const minorUnitSuffix = /(_cents|Cents)$/;

function isMinorAmount(key: string, value: unknown) {
  return minorUnitSuffix.test(key) && (typeof value === 'number' || typeof value === 'string') &&
    /^-?\d+$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

export function displayField(key: string, value?: unknown) {
  if (/^order[ _]?id$/i.test(key)) return 'Order number';
  const label = isMinorAmount(key, value) ? key.replace(minorUnitSuffix, '') : key;
  return stepName(label.replace(/([a-z])([A-Z])/g, '$1 $2'));
}

export function displayValue(key: string, value: unknown, currency: unknown = 'USD') {
  if (/^order[ _]?id$/i.test(key) && typeof value === 'string' && /^ord_\d+$/.test(value)) return value.slice(4);
  if (key === 'reason' && typeof value === 'string' && /^[a-z]+(_[a-z]+)+$/.test(value)) return stepName(value);
  if (isMinorAmount(key, value)) {
    const places = currencyPlaces(currency);
    if (places === undefined) return value + ' minor units';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency) })
      .format(Number(decimalAmount(Number(value), places)));
  }
  return String(value);
}

export function usesInput(value: unknown, path: string): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    if (typeof child !== 'string') return usesInput(child, path);
    return (key === '$expr' || key === 'path') && child.split(/[^\w.]+/).includes(path);
  });
}

export function recordedOrder(steps: readonly { input?: unknown }[]) {
  const orders = new Set<string>();
  for (const { input } of steps) {
    if (!input || typeof input !== 'object' || !('order_number' in input)) continue;
    const number = input.order_number;
    if (typeof number !== 'string' && typeof number !== 'number') continue;
    const label = String(number).trim().replace(/^#/, '');
    if (label) orders.add(label);
  }
  return orders.size === 1 ? `Order #${[...orders][0]}` : undefined;
}

export function testFields(value: unknown, skippedWrite: boolean) {
  if (!skippedWrite || !value || typeof value !== 'object' || !('args' in value)) return value;
  const args = value.args;
  return args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length ? args : value;
}

export function recordedOrderTotal(steps: readonly { input?: unknown }[]) {
  if (!recordedOrder(steps)) return undefined;
  let total: string | undefined;
  for (const { input } of steps) {
    if (!input || typeof input !== 'object' || !('total_cents' in input)) continue;
    if (!('order_number' in input) || !('currency' in input) || currencyPlaces(input.currency) === undefined ||
        !isMinorAmount('total_cents', input.total_cents) || !recordedOrder([{ input }])) return undefined;
    const amount = displayValue('total_cents', input.total_cents, input.currency);
    if (total !== undefined && total !== amount) return undefined;
    total = amount;
  }
  return total;
}
