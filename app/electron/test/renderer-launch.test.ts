// The renderer's first launch (src/main/renderer-launch.ts): agentd coming up while start-up still waits for the
// display keys launches nothing, so the launch after the wait takes her place per display.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rendererLaunch } from '../src/main/renderer-launch.ts';

/** RendererSupervisor's start and startIfStopped: a launch is refused while a child exists, as the supervisor's own is. */
function fakeRenderer(keysRead: () => boolean) {
  const launches: { keysRead: boolean }[] = [];
  let child = false;
  const launch = () => {
    if (child) return;
    child = true;
    launches.push({ keysRead: keysRead() });
  };
  return { launches, start: launch, startIfStopped: launch };
}

test('agentd running during the display-key wait launches no renderer; the launch after the wait has the keys', () => {
  let keysRead = false;
  const renderer = fakeRenderer(() => keysRead);
  const launch = rendererLaunch(renderer);
  launch.agentdRunning();
  // The keys arrive before the wait times out, so no late placement runs.
  keysRead = true;
  launch.launch();
  assert.deepEqual(renderer.launches, [{ keysRead: true }]);
});

test('agentd running after the launch starts a stopped renderer again', () => {
  const calls: string[] = [];
  const launch = rendererLaunch({ start: () => calls.push('start'), startIfStopped: () => calls.push('startIfStopped') });
  launch.launch();
  launch.agentdRunning();
  assert.deepEqual(calls, ['start', 'startIfStopped']);
});

test('without a renderer nothing launches', () => {
  const launch = rendererLaunch(null);
  launch.agentdRunning();
  launch.launch();
});
