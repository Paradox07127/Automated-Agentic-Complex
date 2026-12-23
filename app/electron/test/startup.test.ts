import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startupWindow } from '../src/main/main-window.ts';

test('a launch never leaves the user with nothing on screen: a config error, a first run and an empty library each open a window', () => {
  for (const [configError, characters, onboardingDone, open] of [[true, 0, false, 'main'], [false, 0, false, 'onboarding'], [false, 0, true, 'main'], [false, 1, true, 'none']] as const) {
    assert.equal(startupWindow({ configError, characters, onboardingDone }).open, open);
  }
});
