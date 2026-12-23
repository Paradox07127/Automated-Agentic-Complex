import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentCharacterOf } from '../src/main/wiring.ts';

test('a switch to a text-only character is shown though the stopped renderer still reports the one before', () => {
  assert.equal(currentCharacterOf({ current: 'cedar' }, { currentCharacter: 'si' }, 'si'), 'cedar');
});
