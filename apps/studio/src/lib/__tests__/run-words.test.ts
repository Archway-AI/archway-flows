import { describe, expect, it } from 'vitest';
import { durationText, runAgainProblem, runState, startedBy, stepName, stoppedBecause, whenText } from '../run-words';

describe('the words on the Runs page', () => {
  it('has a word and a filter for every status the server can send', () => {
    const statuses = ['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed'];
    for (const status of statuses) {
      expect(runState(status).word).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
      expect(runState(status).filter).not.toBe('');
    }
    expect(runState('something_new').word).toBe('Unknown');
  });

  it('counts a run with an open approval as waiting for a person', () => {
    expect(runState('running', 'action-1')).toMatchObject({ word: 'Waiting for approval', filter: 'waiting_approval' });
  });

  it('says what started a run', () => {
    expect(startedBy({ type: 'connections_event', eventName: 'order_created' })).toEqual({ words: 'Order created in Commerce', app: 'commerce' });
    expect(startedBy({ type: 'connections_event', eventName: 'vip_escalation' }).words).toBe('VIP escalation in Help Desk');
    expect(startedBy({ type: 'webhook', provider: 'stripe' })).toEqual({ words: 'A message from Stripe', app: 'stripe' });
    expect(startedBy({ type: 'webhook', provider: 'archway' }).words).toBe('A message from another system');
    expect(startedBy({ type: 'schedule' }).words).toBe('On a schedule');
    expect(startedBy(undefined)).toEqual({ words: '', app: 'flows' });
  });

  it('says why a run stopped without showing a code', () => {
    expect(stoppedBecause('CONNECT_TRANSPORT')).toBe('The connected service could not be reached.');
    expect(stoppedBecause('SOME_NEW_CODE')).toBe('Something went wrong in a step.');
    expect(stepName('get_order')).toBe('Get order');
    expect(stoppedBecause(undefined, 'start_failed')).toBe('The run could not be started.');
    expect(stoppedBecause(undefined, 'timed_out')).toBe('The run took too long.');
  });

  it('puts a refused run again into a sentence', () => {
    expect(runAgainProblem('invalid_replay_node')).toBe('This run cannot be run again from this step.');
    expect(runAgainProblem('workflow_start_uncertain')).toContain('Look at the list');
    expect(runAgainProblem('You do not have access to this.')).toBe('You do not have access to this.');
  });

  it('says when and how long in the time of the reader', () => {
    const now = new Date(2026, 11, 23, 12, 0);
    const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();
    expect(whenText(at(2026, 11, 23, 11, 48), now)).toBe('12 min ago');
    expect(whenText(at(2026, 11, 23, 9, 5), now)).toBe('Today, 09:05');
    expect(whenText(at(2026, 11, 22, 16, 40), now)).toBe('Yesterday, 16:40');
    expect(whenText(at(2026, 11, 19, 17, 4), now)).toBe('19 Dec, 17:04');
    expect(whenText(at(2025, 11, 19, 17, 4), now)).toBe('19 Dec 2025, 17:04');
    expect([durationText(40), durationText(900), durationText(125_000), durationText(7_200_000)]).toEqual(['under 0.1 s', '0.9 s', '2 min', '2 h']);
  });
});
