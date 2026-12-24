import { describe, expect, it } from 'vitest';
import { durationText, runAgainProblem, runState, statusesFor, stepName, stoppedBecause, whenText } from '../run-words';

describe('the words on the Runs page', () => {
  it('has a word and a filter for every status the server can send', () => {
    const statuses = ['pending', 'queued', 'running', 'waiting', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed'];
    for (const status of statuses) {
      expect(runState({ status }).word).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
      expect(runState({ status }).filter).not.toBe('');
      expect(statusesFor(runState({ status }).filter).split(',')).toContain(status);
    }
    expect(runState({ status: 'something_new' }).word).toBe('Unknown');
  });

  it('takes the word of the server on whether a run waits for a person', () => {
    expect(runState({ status: 'running', awaitingApproval: true })).toMatchObject({ word: 'Waiting for approval', filter: 'waiting_approval' });
    expect(runState({ status: 'running' }).word).toBe('Running');
  });

  it('says a run that was given up on before it began did not start', () => {
    const given = { status: 'timed_out', errorSummary: 'Reaped stale pending run' };
    expect(runState(given)).toMatchObject({ word: 'Did not start', filter: 'failed' });
    expect(stoppedBecause(given.errorSummary, given.status)).toBe('The run could not be started.');
  });

  it('says why a run stopped without showing a code', () => {
    expect(stoppedBecause('CONNECT_TRANSPORT')).toBe('The connected service could not be reached.');
    expect(stoppedBecause('SOME_NEW_CODE')).toBe('Something went wrong in a step.');
    expect(stoppedBecause('QUOTA_EXCEEDED')).toBe('Your organization reached its limit for runs.');
    expect(stoppedBecause('SCHEMA_HASH_MISMATCH')).toContain('publish it again');
    expect(stoppedBecause('WARRANT_BINDING_MISMATCH')).toBe('The approval could not be used, so the step did not go ahead.');
    for (const code of ['ACTION_MISMATCH', 'uncertain_start', 'uncertain_in_flight']) {
      expect(stoppedBecause(code)).toContain('Check before you run it again.');
    }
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
    expect(whenText(at(2026, 11, 23, 12, 5), now)).toBe('Just now');
    expect(whenText(at(2026, 11, 23, 11, 48), now)).toBe('12 min ago');
    expect(whenText(at(2026, 11, 23, 9, 5), now)).toBe('Today, 09:05');
    expect(whenText(at(2026, 11, 22, 16, 40), now)).toBe('Yesterday, 16:40');
    expect(whenText(at(2026, 11, 19, 17, 4), now)).toBe('19 Dec, 17:04');
    expect(whenText(at(2025, 11, 19, 17, 4), now)).toBe('19 Dec 2025, 17:04');
    expect([durationText(40), durationText(900), durationText(125_000), durationText(7_200_000)]).toEqual(['under 0.1 s', '0.9 s', '2 min', '2 h']);
  });
});
