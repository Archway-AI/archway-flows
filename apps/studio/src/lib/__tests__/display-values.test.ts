import { controlIssues } from '../control-issues';
import { expect, it } from 'vitest';
import { testFields, displayField, displayValue, recordedOrder, recordedOrderTotal, usesInput } from '../display-values';

it('labels money and preserves other quantities and unknown values', () => {
  expect(displayField('total_cents', 78500)).toBe('Total');
  expect(displayValue('total_cents', 78500)).toBe('78500 minor units');
  expect(displayValue('total_cents', 78500, 'USD')).toBe('$785.00');
  expect(displayValue('total_cents', 0, undefined)).toBe('0 minor units');
  expect(displayValue('total_cents', 'Unavailable')).toBe('Unavailable');
  expect(displayValue('order_number', 78500)).toBe('78500');
});

it('shows referenced inputs without matching similarly named fields or literal strings', () => {
  const args = { id: { $expr: 'trigger.order_id' }, note: 'trigger.order' };
  expect(usesInput(args, 'trigger.order_id')).toBe(true);
  expect(usesInput(args, 'trigger.order')).toBe(false);
  expect(usesInput({ path: 'trigger.total_cents' }, 'trigger.total_cents')).toBe(true);
});

it('only identifies a run by a recorded order, without guessing from IDs or mixed orders', () => {
  expect(recordedOrder([{ input: { order_number: 20001 } }])).toBe('Order #20001');
  expect(recordedOrder([{ input: { order_number: '#402' } }])).toBe('Order #402');
  expect(recordedOrder([{ input: { order_id: 'internal' } }])).toBeUndefined();
  expect(recordedOrder([{ input: { order_number: 1 } }, { input: { order_number: 2 } }])).toBeUndefined();
});

it('uses the recorded currency for result amounts', () => {
  expect(displayValue('amount_cents', 78500, 'JPY')).toBe('¥78,500');
  expect(displayValue('amountCents', 78500, 'KWD')).toMatch(/KWD\s*78\.500/);
  expect(displayValue('amount_cents', 78500, 'unknown')).toBe('78500 minor units');
});

it('names a camel-case amount without repeating its storage unit', () => {
  expect(displayField('amountCents', 78500)).toBe('Amount');
});

it('retains the unit without a formatted amount', () => {
  expect(displayField("Order id")).toBe("Order number");
  expect(displayField('amountCents')).toBe('Amount cents');
  expect(displayField('totalCents', 78.5)).toBe('Total cents');
  expect(displayField('total_cents', 'Unavailable')).toBe('Total cents');
});

it('warns about enabling a skipped step even on a skipped path', () => {
  const issues = controlIssues({ id: 'ask', type: 'approval', runMode: 'draft', expiresInSec: -1 }, true);
  expect(issues[0]?.message).toContain('This step is skipped');
  expect(issues[0]?.message).not.toContain('fail if reached');
});

it('shows the arguments of simulated writes without dropping ordinary result fields', () => {
  const output = { dry_run: true, skipped_write: true, args: { order_id: '123', reason: 'review' } };
  expect(testFields(output, true)).toEqual(output.args);
  expect(testFields(output, false)).toBe(output);
  expect(testFields({ args: null }, true)).toEqual({ args: null });
});

it('reads simulated order references and reason codes in words', () => {
  expect(displayValue('reason', 'high_value_review')).toBe('High value review');
  expect(displayValue('order_id', 'ord_4821')).toBe('4821');
});

it('summarizes one recorded order only when totals and currencies agree', () => {
  const input = { order_number: 20431, total_cents: 61200, currency: 'USD' };
  expect(recordedOrderTotal([{ input }, { input }])).toBe('$612.00');
  expect(recordedOrderTotal([{ input: { ...input, total_cents: 0 } }])).toBe('$0.00');
  for (const different of [{ currency: undefined }, { currency: 'EUR' }, { total_cents: 1 }, { order_number: 1 }]) {
    expect(recordedOrderTotal([{ input }, { input: { ...input, ...different } }])).toBeUndefined();
  }
});
