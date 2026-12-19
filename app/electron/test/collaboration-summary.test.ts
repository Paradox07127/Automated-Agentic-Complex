import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collaborationState } from '../src/main/stream/summary.ts';

test('while she waits for the user to finish, the desktop panels still show her at work', () => {
  const state = collaborationState({ on: true, session_id: 's', wanted: true, receiving: true, phase: 'yielding' });
  assert.equal(state.phase, 'acting');
});
